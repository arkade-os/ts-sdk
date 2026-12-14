export { contractHandlers } from "./registry";
export { DefaultContractHandler } from "./default";
export type { DefaultContractParams } from "./default";
export { DelegateContractHandler } from "./delegate";
export type { DelegateContractParams } from "./delegate";
export { BoardingContractHandler } from "./boarding";
export type { BoardingContractParams } from "./boarding";
export { ArkadeContractHandler } from "./arkade";
export { ExecutorContractHandler } from "./executor";
export type { ExecutorContractParams } from "./executor";

// Register built-in handlers
import { contractHandlers } from "./registry";
import { DefaultContractHandler } from "./default";
import { DelegateContractHandler } from "./delegate";
import { BoardingContractHandler } from "./boarding";
import { ArkadeContractHandler } from "./arkade";
import { ExecutorContractHandler } from "./executor";

contractHandlers.register(DefaultContractHandler);
contractHandlers.register(DelegateContractHandler);
contractHandlers.register(BoardingContractHandler);
contractHandlers.register(ArkadeContractHandler);
contractHandlers.register(ExecutorContractHandler);
