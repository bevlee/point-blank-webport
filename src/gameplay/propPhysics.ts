import type { GeometryShape } from '../host/mapGeometry.ts';
import { Quaternion, Vector3 } from 'three';
export interface PropBox {
    center: [
        number,
        number,
        number
    ];
    half: [
        number,
        number,
        number
    ];
    rotation: [
        number,
        number,
        number,
        number
    ];
    owner?: number;
}
export interface PropMesh extends GeometryShape {
    owner?: number;
}
export interface PropGeometry {
    boxes: PropBox[];
    shapes: PropMesh[];
}
export interface PhysicsProp {
    index: number;
    center: [
        number,
        number,
        number
    ];
    life: number | null;
    breakable: boolean;
    objective: boolean;
    netIndex: number | null;
    broken: PropGeometry;
    explosion: {
        damage: number;
        range: number;
    } | null;
}
export interface MovementProps extends PropGeometry {
    objects: PhysicsProp[];
}
export interface ClaimedPane {
    indices: Uint32Array;
    owners: number[];
}
/** Partition panes by the browser's welded-piece ownership rule. A shared pane disappears when any owner breaks. */
export function claimPropPanes(vertices: Float32Array, indices: Uint32Array, boxes: PropBox[]): {
    rest: Uint32Array;
    panes: ClaimedPane[];
} {
    const point = new Vector3();
    const prepared = boxes.map(b => ({ ...b, inverse: new Quaternion(...b.rotation).invert() }));
    const inside = (b: typeof prepared[number], index: number) => {
        point.set(vertices[index * 3] - b.center[0], vertices[index * 3 + 1] - b.center[1], vertices[index * 3 + 2] - b.center[2]).applyQuaternion(b.inverse);
        return Math.abs(point.x) <= b.half[0] + .3 && Math.abs(point.y) <= b.half[1] + .3 && Math.abs(point.z) <= b.half[2] + .3;
    };
    const touching = (v: number) => prepared.filter(b => b.owner !== undefined && inside(b, v));
    const key = (v: number) => `${Math.round(vertices[v * 3] * 1000)},${Math.round(vertices[v * 3 + 1] * 1000)},${Math.round(vertices[v * 3 + 2] * 1000)}`;
    const parent = new Map<string, string>();
    const find = (k: string): string => { let root = k; while (parent.get(root) !== root) {
        const p = parent.get(root);
        if (p === undefined)
            break;
        root = p;
    } parent.set(k, root); return root; };
    for (let t = 0; t < indices.length; t += 3) {
        const ks = [key(indices[t]), key(indices[t + 1]), key(indices[t + 2])];
        for (const k of ks)
            if (!parent.has(k))
                parent.set(k, k);
        parent.set(find(ks[1]), find(ks[0]));
        parent.set(find(ks[2]), find(ks[0]));
    }
    const pieces = new Map<string, number[]>();
    for (let t = 0; t < indices.length; t += 3) {
        const k = find(key(indices[t])), piece = pieces.get(k) ?? [];
        piece.push(t);
        pieces.set(k, piece);
    }
    const rest: number[] = [], panes: ClaimedPane[] = [];
    const claim = (tris: number[], owners: number[]) => panes.push({ indices: Uint32Array.from(tris.flatMap(t => [indices[t], indices[t + 1], indices[t + 2]])), owners });
    for (const tris of pieces.values()) {
        const owners = new Set<number>();
        const whole = tris.every(t => [0, 1, 2].every(k => { const bs = touching(indices[t + k]); for (const b of bs)
            if (b.owner !== undefined)
                owners.add(b.owner); return bs.length > 0; }));
        if (whole) {
            claim(tris, [...owners]);
            continue;
        }
        const per = new Map<number, number[]>();
        for (const t of tris) {
            const b = prepared.find(b => b.owner !== undefined && [0, 1, 2].every(k => inside(b, indices[t + k])));
            if (b?.owner === undefined)
                rest.push(indices[t], indices[t + 1], indices[t + 2]);
            else {
                const ts = per.get(b.owner) ?? [];
                ts.push(t);
                per.set(b.owner, ts);
            }
        }
        for (const [owner, ts] of per)
            claim(ts, [owner]);
    }
    return { rest: Uint32Array.from(rest), panes };
}
