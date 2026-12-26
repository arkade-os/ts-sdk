import { Contract, ContractScope, ContractState, ContractWatchState } from "../contracts/types";
import { scopeOf } from "../contracts/scope";
import { watchStateOf } from "../contracts/types";
import {
    assertPageRequest,
    collectPages,
    pageResult,
    type PageRequest,
    type PageResult,
} from "./page";

/**
 * Filter options for querying contracts.
 */
export interface ContractFilter {
    /** Filter by script(s) */
    script?: string | string[];
    /** Filter by state(s) */
    state?: ContractState | ContractState[];
    /** Filter by contract type(s) */
    type?: string | string[];
    /**
     * Filter by watch state(s). Rows written before the field existed
     * have no stored value and match `"watched"`.
     * @see ContractWatchState
     */
    watch?: ContractWatchState | ContractWatchState[];
    /**
     * Filter by scope(s). Rows without a stored scope resolve via
     * `scopeOf`.
     */
    scope?: ContractScope | ContractScope[];
}

export interface ContractRepository extends AsyncDisposable {
    /**
     * 2 — {@link Contract.watch}. An implementation must persist and
     * round-trip it, and treat a row without one as `"watched"`.
     * 3 — the unpaged `getContracts` is gone; implement `getContractsPage`.
     * 4 — persist contract scope; absent scope resolves via its handler.
     */
    readonly version: 4;

    /**
     * Clear all data from storage.
     */
    clear(): Promise<void>;

    /** Bounded contracts in script order; `after` is exclusive. */
    getContractsPage(
        filter: ContractFilter | undefined,
        page: PageRequest,
    ): Promise<PageResult<Contract>>;

    /**
     * Save or update a contract.
     */
    saveContract(contract: Contract): Promise<void>;

    /**
     * Delete a contract by script.
     */
    deleteContract(script: string): Promise<void>;
}

/** No row satisfies an empty array, so a backend building a predicate must
 * short-circuit rather than omit the clause and match everything. */
export function contractFilterMatchesNothing(filter?: ContractFilter): boolean {
    return [filter?.script, filter?.state, filter?.type, filter?.watch, filter?.scope].some(
        (value) => Array.isArray(value) && value.length === 0,
    );
}

/** `getContractsPage` over rows already in memory; for a custom `ContractRepository`. */
export function pageContracts(
    rows: Contract[],
    filter: ContractFilter | undefined,
    page: PageRequest,
): PageResult<Contract> {
    assertPageRequest(page);
    const matches = <T>(value: T, criterion?: T | T[]) =>
        criterion === undefined ||
        (Array.isArray(criterion) ? criterion.includes(value) : value === criterion);
    const selected = rows
        .filter((contract) => page.after === undefined || contract.script > page.after)
        .filter(
            (contract) =>
                !filter ||
                (matches(contract.script, filter.script) &&
                    matches(contract.state, filter.state) &&
                    matches(contract.type, filter.type) &&
                    matches(watchStateOf(contract), filter.watch) &&
                    matches(scopeOf(contract), filter.scope)),
        )
        .sort((a, b) => (a.script < b.script ? -1 : a.script > b.script ? 1 : 0))
        .slice(0, page.limit + 1);
    return pageResult(selected, page.limit, (contract) => contract.script);
}

export const collectContracts = (
    repository: Pick<ContractRepository, "getContractsPage">,
    filter?: ContractFilter,
) => collectPages((page: PageRequest) => repository.getContractsPage(filter, page));
