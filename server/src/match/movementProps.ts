import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Matrix4, Quaternion, Vector3 } from 'three';
import { z } from 'zod';
import { parseCollisionGlb, type GeometryShape } from '../../../src/host/mapGeometry.ts';
const v3 = z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]);
const quat = z.tuple([z.number().finite(), z.number().finite(), z.number().finite(), z.number().finite()]);
const box = z.object({
    center: v3, half: v3, quat
});
const collision = z.discriminatedUnion('kind', [z.object({ kind: z.literal('boxes'), boxes: z.array(box) }), z.object({ kind: z.literal('visual') }), z.object({ kind: z.literal('none') })]);
const brokenState = z.object({ glb: z.string().optional(), collision: collision.optional() });
const definition = z.object({
    glb: z.string().optional(), collision: collision.optional(), states: z.array(z.string()).optional(), life: z.number().nullable().optional(), breakable: z.boolean().optional(), brokenStates: z.array(brokenState).optional(), bounds: z.object({ min: v3, max: v3 }).optional(), explosion: z.object({ damage: z.number().nonnegative(), range: z.number().positive() }).nullable().optional()
});
const schema = z.object({ objects: z.record(z.string(), definition), props: z.array(z.object({
        object: z.string(), pos: v3, quat, scale: v3, objective: z.string().optional(), net: z.object({ index: z.number().int(), life: z.number() }).optional()
    })) });
import type { MovementProps, PropGeometry } from '../../../src/gameplay/propPhysics.ts';
export type { MovementProps } from '../../../src/gameplay/propPhysics.ts';
/** Both collision states and gameplay metadata come from server assets, never a client break notification. */
export async function loadMovementProps(root: string, name: string): Promise<MovementProps> {
    const json: unknown = JSON.parse(await readFile(path.join(root, 'maps', name, 'props.json'), 'utf8'));
    const data = schema.parse(json), result: MovementProps = {
        boxes: [], shapes: [], objects: []
    };
    const meshes = new Map<string, GeometryShape[]>();
    for (const [index, p] of data.props.entries()) {
        const def = data.objects[p.object];
        if (!def)
            continue;
        const m = new Matrix4().compose(new Vector3(...p.pos), new Quaternion(...p.quat), new Vector3(...p.scale));
        const position = new Vector3(), rotation = new Quaternion(), scale = new Vector3();
        m.decompose(position, rotation, scale);
        const build = async (col: z.infer<typeof collision> | undefined, glb: string | undefined): Promise<PropGeometry> => {
            const target: PropGeometry = { boxes: [], shapes: [] };
            if (!col || col.kind === 'none')
                return target;
            if (col.kind === 'boxes') {
                for (const b of col.boxes) {
                    const c = new Vector3(...b.center).applyMatrix4(m), q = rotation.clone().multiply(new Quaternion(...b.quat));
                    const h = new Vector3(...b.half).multiply(new Vector3(Math.abs(scale.x), Math.abs(scale.y), Math.abs(scale.z)));
                    target.boxes.push({
                        owner: index, center: [c.x, c.y, c.z], half: [h.x, h.y, h.z], rotation: [q.x, q.y, q.z, q.w]
                    });
                }
            }
            else {
                if (!glb || /sound_sign/i.test(def.states?.[0] ?? ''))
                    return target;
                let shapes = meshes.get(glb);
                if (!shapes) {
                    const file = path.resolve(root, glb.replace(/^\/assets\//, ''));
                    if (!file.startsWith(path.resolve(root) + path.sep))
                        throw new Error('prop GLB outside asset directory');
                    shapes = parseCollisionGlb(await readFile(file));
                    meshes.set(glb, shapes);
                }
                const v = new Vector3();
                for (const s of shapes) {
                    const vertices = s.vertices.slice();
                    for (let i = 0; i < vertices.length; i += 3) {
                        v.set(vertices[i], vertices[i + 1], vertices[i + 2]).applyMatrix4(m);
                        vertices[i] = v.x;
                        vertices[i + 1] = v.y;
                        vertices[i + 2] = v.z;
                    }
                    target.shapes.push({
                        owner: index, name: s.name, vertices, indices: s.indices
                    });
                }
            }
            return target;
        };
        const intact = await build(def.collision, def.glb), broken = await build(def.brokenStates?.[0]?.collision, def.brokenStates?.[0]?.glb);
        result.boxes.push(...intact.boxes);
        result.shapes.push(...intact.shapes);
        const center = def.bounds ? new Vector3(...def.bounds.min).add(new Vector3(...def.bounds.max)).multiplyScalar(.5).applyMatrix4(m) : position;
        result.objects.push({
            index, center: [center.x, center.y, center.z], life: p.net && p.net.life >= 0 ? p.net.life : def.life ?? null, breakable: !!def.breakable, objective: !!p.objective, netIndex: p.net?.index ?? null, broken, explosion: def.explosion ?? null
        });
    }
    return result;
}
