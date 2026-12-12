import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MapGeometry } from '../../src/host/mapGeometry.ts';
import { ServerProps } from '../src/match/serverProps.ts';
import { initRapier } from '../src/match/moveShadow.ts';
import { encodePropState, decodePropState, type PropState } from '../../src/net/propState.ts';
function geometry() {
    const g = new MapGeometry(3, 'props', []);
    g.movementProps.boxes = [{
            owner: 0, center: [0, 1, -3], half: [1, 1, .1], rotation: [0, 0, 0, 1]
        }];
    g.movementProps.objects = [{
            index: 0, center: [0, 1, -3], life: 60, breakable: true, objective: false, netIndex: null, broken: { boxes: [], shapes: [] }, explosion: null
        }];
    g.shapes.push({
        name: 'GLASS_01', vertices: new Float32Array([-1, 0, -3, 1, 0, -3, -1, 2, -3, 1, 2, -3]), indices: new Uint32Array([0, 1, 2, 1, 3, 2])
    });
    return g;
}
test('server prop health, pane collision, reset and late-join snapshots agree', async () => {
    await initRapier();
    const changes: PropState[] = [];
    const p = new ServerProps(geometry(), s => changes.push(s), () => { });
    try {
        assert.equal(p.clear([0, 1, 0], [0, 1, -6]), false);
        assert.equal(p.hit(0, 30, 0, 103004, [0, 1, 0], [0, 1, -3]), true);
        assert.deepEqual(p.state().broken, []);
        assert.equal(p.hit(0, 30, 0, 103004, [0, 1, 0], [0, 1, -3]), true);
        assert.deepEqual(p.state().broken, [0]);
        assert.equal(p.clear([0, 1, 0], [0, 1, -6]), true, 'claimed pane disappears too');
        assert.deepEqual(decodePropState(encodePropState(p.state())), p.state());
        assert.equal(p.hit(0, 100, 0, 103004, [0, 1, 0], [0, 1, -3]), false);
        assert.equal(changes.length, 1, 'duplicate break is idempotent');
        p.reset(1);
        assert.equal(p.clear([0, 1, 0], [0, 1, -6]), false);
        assert.deepEqual(p.state().broken, []);
    }
    finally {
        p.world.free();
    }
});
test('a nearer world wall and unknown indexes cannot damage a prop', async () => {
    await initRapier();
    const g = geometry();
    g.shapes.push({
        name: 'wall', vertices: new Float32Array([-2, 0, -1, 2, 0, -1, -2, 3, -1, 2, 3, -1]), indices: new Uint32Array([0, 1, 2, 1, 3, 2])
    });
    const p = new ServerProps(g, () => { }, () => { });
    try {
        assert.equal(p.hit(0, 1000, 0, 103004, [0, 1, 0], [0, 1, -3]), false);
        assert.equal(p.hit(99, 1000, 0, 103004, [0, 1, 0], [0, 1, -3]), false);
        assert.deepEqual(p.state().broken, []);
    }
    finally {
        p.world.free();
    }
});
