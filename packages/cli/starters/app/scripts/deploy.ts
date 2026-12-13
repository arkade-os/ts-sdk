// `arkade deploy` runs this file with --network and --account resolved. Deploy each contract in
// contracts/ with its constructor params, its key params from an account's wallet:
//
// import { account, deploy } from "@arkade-os/cli";
//
// const owner = await account("dev:dev1");
// await deploy("MyContract", { owner: await owner.nextKey() }, { fund: 10_000n });
