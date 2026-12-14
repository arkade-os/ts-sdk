// Stands in for "react" so src/react.ts runs without a renderer: hook slots, state and effects
// after each render, but none of React's scheduling or paint.
import { registerHooks } from "node:module";

registerHooks({
    resolve: (specifier, context, next) =>
        specifier === "react"
            ? { url: import.meta.url, shortCircuit: true }
            : next(specifier, context),
});

interface Slot {
    value?: unknown;
    deps?: readonly unknown[];
    cleanup?: void | (() => void);
    set?: (action: unknown) => void;
}
interface Root {
    hooks: Slot[];
    cursor: number;
    dirty: boolean;
    effects: (() => void)[];
}

let current: Root | null = null;

const changed = (prev?: readonly unknown[], next?: readonly unknown[]) =>
    !prev || !next || prev.length !== next.length || prev.some((v, i) => !Object.is(v, next[i]));

function slot(create: (root: Root) => Slot): Slot {
    const root = current!;
    if (root.cursor === root.hooks.length) root.hooks.push(create(root));
    return root.hooks[root.cursor++];
}

export function useState<S>(initial: S | (() => S)): [S, (action: S | ((prev: S) => S)) => void] {
    const s = slot((root) => {
        const state: Slot = {
            value: typeof initial === "function" ? (initial as () => S)() : initial,
        };
        state.set = (action) => {
            const next =
                typeof action === "function"
                    ? (action as (prev: unknown) => unknown)(state.value)
                    : action;
            if (Object.is(next, state.value)) return;
            state.value = next;
            root.dirty = true;
        };
        return state;
    });
    return [s.value as S, s.set!];
}

export const useRef = <T>(initial: T): { current: T } =>
    slot(() => ({ value: { current: initial } })).value as { current: T };

export function useMemo<T>(factory: () => T, deps: readonly unknown[]): T {
    const s = slot(() => ({}));
    if (changed(s.deps, deps)) {
        s.value = factory();
        s.deps = deps;
    }
    return s.value as T;
}

export const useCallback = <T>(callback: T, deps: readonly unknown[]): T =>
    useMemo(() => callback, deps);

export function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void {
    const s = slot(() => ({}));
    if (!changed(s.deps, deps)) return;
    s.deps = deps;
    current!.effects.push(() => {
        if (typeof s.cleanup === "function") s.cleanup();
        s.cleanup = effect();
    });
}

/** Renders `hook` like a component: one render, its effects, then re-renders until state settles. */
export function renderHook<P, R>(hook: (props: P) => R, props: P) {
    const root: Root = { hooks: [], cursor: 0, dirty: false, effects: [] };
    let result!: R;
    const render = () => {
        current = root;
        root.cursor = 0;
        root.dirty = false;
        root.effects = [];
        try {
            result = hook(props);
        } finally {
            current = null;
        }
        return result;
    };
    const settle = () => {
        for (let i = 0; root.dirty; i++) {
            if (i > 50) throw new Error("render loop");
            render();
            commit();
        }
        return result;
    };
    const commit = () => {
        for (const run of root.effects.splice(0)) run();
        return settle();
    };
    render();
    commit();
    return {
        get result() {
            return result;
        },
        /** One render with no effects run: what a component shows before its effects. */
        render,
        commit,
        settle,
        rerender(next: P) {
            props = next;
            render();
            return commit();
        },
        unmount() {
            for (const s of root.hooks) if (typeof s.cleanup === "function") s.cleanup();
        },
    };
}

export const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
