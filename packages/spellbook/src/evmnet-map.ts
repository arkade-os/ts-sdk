import { bn254 } from "@noble/curves/bn254.js";

const { Fp } = bn254.fields;
const fieldPrime = Fp.ORDER;

// SvdW map for z=1, as used by drand EVMnet and Arkade Heroes' beacon.
const c2 = (fieldPrime - 1n) / 2n;
const c3 = 0x016789af3a83522eb353c98fc6b36d713d5d8d1cc5dffffffan;
const c4 = Fp.div(Fp.neg(16n), 3n);

export function mapToG1(u: bigint) {
    const uu = Fp.mul(4n, Fp.sqr(u));
    const plus = Fp.add(1n, uu);
    const minus = Fp.sub(1n, uu);
    const inverse = Fp.pow(Fp.mul(plus, minus), fieldPrime - 2n);
    const delta = Fp.mul(c3, Fp.mul(Fp.mul(u, minus), inverse));
    const equation = (x: bigint) => Fp.add(Fp.mul(Fp.sqr(x), x), 3n);
    const x1 = Fp.sub(c2, delta);
    const x2 = Fp.add(c2, delta);
    let x = Fp.add(1n, Fp.mul(c4, Fp.sqr(Fp.mul(Fp.sqr(plus), inverse))));
    if (Fp.pow(equation(x1), c2) === 1n) x = x1;
    else if (Fp.pow(equation(x2), c2) === 1n) x = x2;

    const g = equation(x);
    const y = Fp.pow(g, (fieldPrime + 1n) / 4n);
    if (Fp.sqr(y) !== g) throw new Error("EVMnet hash could not be mapped to G1");
    return bn254.G1.Point.fromAffine({ x, y: (u & 1n) === (y & 1n) ? y : Fp.neg(y) });
}
