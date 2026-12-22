import { DefaultVtxo } from "@arkade-os/sdk";
import { hex } from "@scure/base";

export const app = "http://127.0.0.1:4173";
export const wallet = "http://127.0.0.1:4174";
export const relay = "ws://127.0.0.1:4175/";
export const operatorPubkey = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";

export function address(pubKey: Uint8Array) {
    const serverPubKey = hex.decode(operatorPubkey);
    return new DefaultVtxo.Script({
        serverPubKey,
        pubKey,
        csvTimelock: DefaultVtxo.Script.DEFAULT_TIMELOCK,
    }).address("tark", serverPubKey);
}

export const element = <T extends HTMLElement = HTMLElement>(id: string) =>
    document.getElementById(id) as T;
export function showDetails(title: string, data: unknown) {
    element("details").hidden = false;
    element("description").textContent = title;
    element("payload").textContent = JSON.stringify(data, null, 2);
}
export function notice(message: string) {
    element("notice").textContent = message;
}
