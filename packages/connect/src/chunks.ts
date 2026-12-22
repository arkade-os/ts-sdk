import type { Event } from "nostr-tools/pure";

// NIP-44 pads a larger part past 65,536 characters, the default event limit of strfry.
const PART_BYTES = 40_000;
// Keep each NIP-44 plaintext within the original two-byte length format.
const MAX_PART_BYTES = 60_000;
const MAX_PARTS = 16;
const encoder = new TextEncoder();

export function split(payload: unknown): string[] {
    // nostr-tools' decoder strips a leading U+FEFF at each part boundary.
    let remaining = JSON.stringify(payload).replaceAll("\uFEFF", "\\uFEFF");
    if (remaining.length <= PART_BYTES / 3) return [remaining];
    if (remaining.length > PART_BYTES * MAX_PARTS) throw new RangeError("Message too large");
    const parts: string[] = [];
    const buffer = new Uint8Array(PART_BYTES);
    while (remaining.length) {
        if (parts.length === MAX_PARTS) throw new RangeError("Message too large");
        const { read } = encoder.encodeInto(remaining, buffer);
        parts.push(remaining.slice(0, read));
        remaining = remaining.slice(read);
    }
    return parts;
}

export function tag(event: Event, name: string, length = 2) {
    const tags = event.tags.filter((t) => t[0] === name);
    if (tags.length > 1 || (tags.length && tags[0].length !== length)) {
        throw new Error("Ambiguous tag");
    }
    return tags[0];
}

type Assembly = {
    parts: Map<number, string>;
    count: number;
    first?: string;
    expires: number;
    timer: ReturnType<typeof setTimeout>;
};

/** One inbox per author, recipient and event kind. */
export class Inbox {
    private groups = new Map<string, Assembly>();

    add(event: Event, text: string, expires: number) {
        const now = Date.now();
        if (expires <= now || encoder.encode(text).length > MAX_PART_BYTES) return;
        const chunk = tag(event, "chunk", 3);
        const id = tag(event, "c")?.[1];
        if (!chunk && id == null) return { text, first: event.id, expires };
        if (!chunk || !id || !/^[0-9a-f]{32}$/.test(id)) return;
        const index = Number(chunk[1]);
        const count = Number(chunk[2]);
        if (
            !Number.isInteger(index) ||
            index < 0 ||
            index >= count ||
            String(index) !== chunk[1] ||
            !Number.isInteger(count) ||
            count < 2 ||
            count > MAX_PARTS ||
            String(count) !== chunk[2]
        )
            return;
        const key = id + (tag(event, "e")?.[1] ?? "");
        // A suspended tab can receive messages before overdue timers run.
        for (const [id, pending] of this.groups) {
            if (pending.expires <= now) {
                clearTimeout(pending.timer);
                this.groups.delete(id);
            }
        }
        const expireAt = (at: number) => setTimeout(() => this.groups.delete(key), at - now);
        let group = this.groups.get(key);
        if (!group) {
            if (this.groups.size >= 8) return;
            const end = Math.min(expires, now + 120_000);
            group = {
                parts: new Map(),
                count,
                expires: end,
                timer: expireAt(end),
            };
            this.groups.set(key, group);
        }
        if (count !== group.count || group.parts.has(index)) return;
        if (expires < group.expires) {
            clearTimeout(group.timer);
            group.expires = expires;
            group.timer = expireAt(expires);
        }
        group.parts.set(index, text);
        if (index === 0) group.first = event.id;
        if (group.parts.size !== count || !group.first) return;
        clearTimeout(group.timer);
        this.groups.delete(key);
        if (group.expires <= Date.now()) return;
        return {
            first: group.first,
            expires: group.expires,
            text: Array.from({ length: count }, (_, i) => group.parts.get(i)).join(""),
        };
    }

    clear() {
        for (const { timer } of this.groups.values()) clearTimeout(timer);
        this.groups.clear();
    }
}
