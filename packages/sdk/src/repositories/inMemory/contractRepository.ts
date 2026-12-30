import { ContractFilter, ContractRepository, pageContracts } from "../contractRepository";
import type { Contract } from "../../contracts";
import type { PageRequest, PageResult } from "../page";

/**
 * In-memory implementation of ContractRepository.
 * Data is ephemeral and scoped to the instance.
 */
export class InMemoryContractRepository implements ContractRepository {
    readonly version = 4 as const;
    private readonly contractsByScript = new Map<string, Contract>();

    async clear(): Promise<void> {
        this.contractsByScript.clear();
    }

    async getContractsPage(
        filter: ContractFilter | undefined,
        page: PageRequest,
    ): Promise<PageResult<Contract>> {
        return pageContracts([...this.contractsByScript.values()], filter, page);
    }

    async saveContract(contract: Contract): Promise<void> {
        this.contractsByScript.set(contract.script, contract);
    }

    async deleteContract(script: string): Promise<void> {
        this.contractsByScript.delete(script);
    }

    async [Symbol.asyncDispose](): Promise<void> {
        // nothing to dispose, data is ephemeral and scoped to the instance
        return;
    }
}
