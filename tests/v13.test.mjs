import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = name => readFileSync(new URL("../public/v13/" + name, import.meta.url));
const { assets } = JSON.parse(read("manifest.json"));
test("V13 has nine poses and eight expressions per character", () => {
  assert.equal(assets.length, 34);
  for (const dog of ["xiaobai", "xiaojimao"]) {
    for (const [kind, start] of [["A", 0], ["E", 1]]) {
      const hashes = new Set();
      for (let i = start; i <= 8; i++) {
        const file = dog + "-" + kind + "0" + i + ".glb";
        const entry = assets.find(asset => asset.file === file);
        assert.ok(entry, file);
        hashes.add(entry.sha256);
      }
      assert.equal(hashes.size, 9 - start);
    }
  }
});

for (const entry of assets) test(entry.file, () => {
  const bytes = read(entry.file);
  assert.equal(bytes.length, entry.bytes);
  assert.ok(bytes.length < 5000000);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), entry.sha256);
  assert.equal(bytes.toString("ascii",0,4), "glTF");
  assert.equal(bytes.readUInt32LE(4), 2);
  assert.equal(bytes.readUInt32LE(8), bytes.length);
  const end = 20 + bytes.readUInt32LE(12);
  const doc = JSON.parse(bytes.toString("utf8",20,end));
  assert.equal(bytes.readUInt32LE(end), bytes.length - end - 8);
  assert.equal(doc.materials.length, entry.materials);
  const names = doc.materials.map(m => m.name);
  if (entry.file.includes("-A")) {
    assert.equal(doc.extras.head.length,16);
    assert.ok(names.includes("Black bean"));
    assert.ok(names.includes(entry.file.startsWith("xiaobai") ? "Paw blush" : "Apricot jelly"));
    if (entry.file.startsWith("xiaojimao")) assert.ok(names.includes("Scarlet suede"));
    assert.ok(entry.vertices > 5000);
  } else assert.ok(names.includes("Soft black piping"));
  let vertices = 0, triangles = 0;
  for (const primitive of doc.meshes[0].primitives) {
    const [pos, normal, idx] = [primitive.attributes.POSITION,primitive.attributes.NORMAL,primitive.indices]
      .map(i => doc.accessors[i]);
    assert.equal(pos.count, normal.count);
    assert.equal(idx.componentType, 5123);
    assert.equal(idx.count % 3, 0);
    const start = end + 8 + doc.bufferViews[idx.bufferView].byteOffset;
    for (let i = 0; i < idx.count; i++) assert.ok(bytes.readUInt16LE(start+2*i) < pos.count);
    vertices += pos.count;
    triangles += idx.count / 3;
  }
  assert.equal(vertices,entry.vertices);
  assert.equal(triangles,entry.triangles);
});
