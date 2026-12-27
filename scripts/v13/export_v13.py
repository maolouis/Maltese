"""Run with Python -B and bpy 4.5.9. Emit static indexed glTF in Y-up coordinates."""
import argparse
import hashlib
import json
import struct
from pathlib import Path

import bpy
import numpy as np
from mathutils import Matrix

parser = argparse.ArgumentParser()
parser.add_argument("source", type=Path)
parser.add_argument("output", type=Path)
args = parser.parse_args()
src, out = args.source.resolve(), args.output.resolve()
if src.parent.parent in (out, *out.parents):
    parser.error("Output must be outside the reference tree")
out.mkdir(parents=True, exist_ok=True)
bpy.ops.wm.open_mainfile(filepath=str(src), use_scripts=False)
scene = bpy.context.scene
axis = Matrix.Rotation(-1.57079632679, 4, 'X')
palette = {
    'Snow ground': [.96, .935, .89], 'Honey biscuit ground': [1, .59, .19],
    'Apricot ground': [.73, .32, .08], 'Scarlet suede': [.88, .025, .02],
    'Paw blush': [1, .43, .49], 'Apricot jelly': [.99, .33, .19],
    'Catchlight': [1, 1, 1], 'Tear • lagoon': [.018, .472, .78],
    'Petal • blush': [.97, .206, .18], 'Petal • tongue': [.87, .113, .115],
    'Mouth • jam': [.141, .010, .016],
}


def geometry(obj, transform):
    # Decimate a private, unparented copy. Never evaluate procedural hair.
    mesh = bpy.data.meshes.new_from_object(obj) if obj.type == 'CURVE' else obj.data.copy()
    copy = bpy.data.objects.new('proxy', mesh)
    scene.collection.objects.link(copy)
    mod = copy.modifiers.new('budget', 'DECIMATE')
    mod.ratio = min(1, (3200 if '躯干' in obj.name else 1450 if 'Round head' in obj.name
                        else 440 if 'foundation' in obj.name else 125) / len(mesh.vertices))
    evaluated = copy.evaluated_get(bpy.context.evaluated_depsgraph_get())
    data = evaluated.to_mesh()
    data.transform(transform @ obj.matrix_world)
    data.calc_loop_triangles()
    xyz = np.empty((len(data.vertices), 3), '<f4')
    normals = np.empty_like(xyz)
    indices = np.empty(len(data.loop_triangles)*3, '<u2')
    data.vertices.foreach_get('co', xyz.ravel())
    data.vertices.foreach_get('normal', normals.ravel())
    data.loop_triangles.foreach_get('vertices', indices)
    evaluated.to_mesh_clear()
    bpy.data.objects.remove(copy, do_unlink=True)
    bpy.data.meshes.remove(mesh)
    return xyz, normals, indices


def write(name, groups, extras):
    binary = bytearray()
    views, accessors, materials, primitives = [], [], [], []

    def append(array):
        view = dict(buffer=0, byteOffset=len(binary), byteLength=array.nbytes)
        binary.extend(array.tobytes())
        binary.extend(bytes(-len(binary) % 4))
        vector = array.ndim == 2
        entry = dict(bufferView=len(views), componentType=5126 if vector else 5123,
                     type='VEC3' if vector else 'SCALAR', count=len(array))
        if vector:
            entry.update(min=array.min(0).tolist(), max=array.max(0).tolist())
        views.append(view)
        accessors.append(entry)
        return len(views)-1

    vertices = triangles = 0
    for mat, parts in sorted(groups.items()):
        positions, normals, indices = zip(*parts)
        offsets = np.cumsum([0]+[len(p) for p in positions])
        assert 0 < offsets[-1] < 65536
        ids = np.concatenate([i+int(o) for i, o in zip(indices, offsets)])
        assert ids.dtype == np.uint16 and ids.max() < offsets[-1]
        vertices += int(offsets[-1])
        triangles += len(ids)//3
        attrs = dict(POSITION=append(np.vstack(positions)), NORMAL=append(np.vstack(normals)))
        primitives.append(dict(attributes=attrs, indices=append(ids), material=len(materials)))
        color = palette.get(mat, [.009, .006, .008])
        materials.append(dict(name=mat, pbrMetallicRoughness=dict(
            baseColorFactor=color+[1], metallicFactor=0, roughnessFactor=.92)))
    doc = dict(asset=dict(version='2.0'), scene=0, scenes=[dict(nodes=[0])],
               nodes=[dict(mesh=0)], meshes=[dict(primitives=primitives)], extras=extras,
               buffers=[dict(byteLength=len(binary))], bufferViews=views,
               accessors=accessors, materials=materials)
    meta = json.dumps(doc, separators=(',', ':')).encode()
    meta += b' ' * (-len(meta) % 4)
    blob = (struct.pack('<4sIII4s', b'glTF', 2, 28+len(meta)+len(binary), len(meta), b'JSON')
            + meta + struct.pack('<I4s', len(binary), b'BIN\0') + binary)
    (out/name).write_bytes(blob)
    print(name, len(blob), list(groups), flush=True)
    return dict(file=name, bytes=len(blob), vertices=vertices, triangles=triangles,
                materials=len(groups), sha256=hashlib.sha256(blob).hexdigest())


assets = []
for dog in ['Xiaobai', 'Xiaojimao']:
    root = bpy.data.objects[dog]
    head = bpy.data.objects[dog+' Round head']
    objects = sorted(root.children_recursive, key=lambda o: o.name)
    for frame in [1, *range(11, 19), *range(2, 10)]:
        scene.frame_set(frame)
        face = 2 <= frame <= 9
        code = f'E{frame-1:02}' if face else f'A{max(frame-10, 0):02}'
        transform = axis @ (head.matrix_world.inverted() if face else Matrix.Translation(-root.matrix_world.translation))
        groups = {}
        for obj in objects:
            if obj.type not in ('MESH', 'CURVE') or obj.hide_render:
                continue
            expression = ' · E' in obj.users_collection[0].name
            if expression != face or obj.name.startswith(('Smile', 'Philtrum', 'Eye')):
                continue
            groups.setdefault(obj.active_material.name, []).append(geometry(obj, transform))
        assert groups and (face or any(code+' • 躯干' in o.name and not o.hide_render for o in objects))
        anchor = transform @ head.matrix_world @ axis.inverted()
        assets.append(write(f'{dog.lower()}-{code}.glb', groups,
                            {} if face else dict(head=list(sum(map(list, anchor.transposed()), [])))))
(out/'manifest.json').write_text(json.dumps(dict(sourceSha256=hashlib.sha256(src.read_bytes()).hexdigest(),
    assets=assets), indent=2)+'\n', encoding='utf8')
