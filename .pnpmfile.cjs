// @arkade-os/vm is an unpublished optional peer of the SDK: the lockfile cannot resolve it yet.
module.exports = {
    hooks: {
        readPackage(pkg) {
            if (pkg.name === "@arkade-os/sdk") delete pkg.peerDependencies?.["@arkade-os/vm"];
            return pkg;
        },
    },
};
