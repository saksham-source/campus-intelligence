import {
  BoxGeometry, CylinderGeometry, ExtrudeGeometry, Group, IcosahedronGeometry, InstancedMesh,
  MeshStandardMaterial, Object3D, Shape
} from './vendor/three/three.module.min.js';

const palette = {
  limestone: '#e4d9d2', plaster: '#d0c3d3', trim: '#f3e5d7', roof: '#8c789e',
  reveal: '#645472', glass: '#514a76', glassLight: '#777193', lantern: '#d9a376',
  base: '#42324f', baseEdge: '#715c81', ground: '#b3a1ae', paving: '#dac7bc',
  lawn: '#707c49', lawnLight: '#8d9863', leaf: '#667050', leafLight: '#8a9269',
  bark: '#574333', bench: '#8a634d'
};

function archProfile() {
  const profile = new Shape();
  profile.moveTo(-0.5, 0);
  profile.lineTo(0.5, 0);
  profile.lineTo(0.5, 0.65);
  profile.quadraticCurveTo(0.5, 1, 0, 1);
  profile.quadraticCurveTo(-0.5, 1, -0.5, 0.65);
  profile.closePath();
  return new ExtrudeGeometry(profile, { depth: 1, bevelEnabled: false, curveSegments: 8 });
}

export function createCampus() {
  const campus = new Group();
  const geometries = {
    box: new BoxGeometry(),
    arch: archProfile(),
    disk: new CylinderGeometry(1, 1, 1, 48),
    trunk: new CylinderGeometry(0.62, 1, 1, 8),
    crown: new IcosahedronGeometry(1, 2)
  };
  const materials = Object.fromEntries(Object.entries(palette).map(([name, color]) => [
    name, new MeshStandardMaterial({
      color,
      roughness: name.startsWith('glass') ? 0.31 : 0.82,
      ...(name === 'lantern' ? { emissive: '#bf7950', emissiveIntensity: 0.47 } : {})
    })
  ]));
  // Batch repeated architectural parts and landscaping into a draw call per material and shape.
  const batches = new Map();
  const pose = new Object3D();
  function place(material, x, y, z, width, height, depth, angle = 0, shape = 'box') {
    const key = shape + '/' + material;
    if (!batches.has(key)) batches.set(key, { geometry: geometries[shape], material: materials[material], matrices: [] });
    pose.position.set(x, y, z);
    pose.rotation.y = angle;
    pose.scale.set(width, height, depth);
    pose.updateMatrix();
    batches.get(key).matrices.push(pose.matrix.clone());
  }

  function wall(x, z, bearing) {
    const cosine = Math.cos(bearing);
    const sine = Math.sin(bearing);
    return (material, offset, y, outward, width, height, depth, shape) =>
      place(material, x + cosine * offset + sine * outward, y, z - sine * offset + cosine * outward,
        width, height, depth, bearing, shape);
  }

  function archedWindow(face, x, sill, width, height, material) {
    face('reveal', x, sill - 0.035, 0.025, width + 0.12, height + 0.11, 0.055, 'arch');
    face(material, x, sill, 0.082, width, height, 0.035, 'arch');
    face('plaster', x, sill + height * 0.46, 0.124, 0.035, height * 0.91, 0.045);
    face('plaster', x, sill + height * 0.48, 0.124, width * 0.97, 0.035, 0.045);
    face('trim', x, sill - 0.04, 0.12, width + 0.12, 0.075, 0.23);
  }

  function ribbonWindows(face, width, y, count) {
    const spacing = width / (count + 0.65);
    face('reveal', 0, y, 0.021, width - 0.28, 0.69, 0.07);
    for (let index = 0; index < count; index++) {
      const offset = (index - (count - 1) / 2) * spacing;
      face(index % 4 === 2 ? 'lantern' : 'glassLight', offset, y, 0.067, spacing - 0.068, 0.54, 0.07);
    }
    face('trim', 0, y - 0.37, 0.065, width - 0.19, 0.075, 0.19);
  }

  function block({ x, z, width, depth, height, arches, tower = false }) {
    const floor = 0.3;
    place('limestone', x, floor + height / 2, z, width, height, depth);
    place('trim', x, floor + 0.14, z, width + 0.12, 0.26, depth + 0.12);
    place('trim', x, floor + height - 0.06, z, width + 0.21, 0.15, depth + 0.21);
    place('roof', x, floor + height + 0.1, z, width + 0.12, 0.17, depth + 0.12);
    const sides = [
      [x, z + depth / 2, 0, width], [x + width / 2, z, Math.PI / 2, depth],
      [x, z - depth / 2, Math.PI, width], [x - width / 2, z, -Math.PI / 2, depth]
    ];
    for (const [faceX, faceZ, angle, span] of sides) {
      const face = wall(faceX, faceZ, angle);
      if (tower) {
        archedWindow(face, 0, 0.68, span * 0.64, height - 1, 'glass');
        for (let level = 1; level < 5; level++) {
          face('trim', 0, 0.7 + level * 0.79, 0.14, span * 0.62, 0.035, 0.03);
        }
      } else {
        const count = Math.max(2, Math.round(arches * span / width));
        const spacing = (span - 0.38) / count;
        for (let index = 0; index < count; index++) {
          const offset = (index - (count - 1) / 2) * spacing;
          archedWindow(face, offset, 0.5, spacing - 0.16, height * 0.55,
            index % 3 === 1 ? 'lantern' : 'glass');
        }
        ribbonWindows(face, span, floor + height - 0.56, Math.max(3, count * 2));
      }
      for (const side of [-1, 1]) {
        face('trim', side * (span / 2 - 0.09), floor + height / 2, 0.02, 0.13, height - 0.2, 0.09);
      }
    }
  }

  function skylight(x, z, y, width, depth) {
    place('reveal', x, y + 0.22, z, width, 0.48, depth);
    place('roof', x, y + 0.51, z, width + 0.14, 0.13, depth + 0.14);
    const front = wall(x, z + depth / 2, 0);
    for (let index = 0; index < 8; index++) {
      front(index % 3 === 0 ? 'lantern' : 'glassLight', (index - 3.5) * width / 8,
        y + 0.23, 0.035, width / 8 - 0.04, 0.34, 0.05);
    }
  }

  function tree(x, z, size, index) {
    place('bark', x, 0.74 * size + 0.24, z, 0.12 * size, 1.1 * size, 0.12 * size, 0, 'trunk');
    place('leaf', x, 1.35 * size + 0.25, z, 0.52 * size, 0.58 * size, 0.46 * size, index, 'crown');
    place('leafLight', x + 0.26 * size, 1.38 * size + 0.25, z - 0.09,
      0.37 * size, 0.41 * size, 0.37 * size, index, 'crown');
    place('leaf', x - 0.3 * size, 1.16 * size + 0.25, z + 0.05,
      0.34 * size, 0.38 * size, 0.32 * size, index, 'crown');
  }

  function steps(x, z, width) {
    for (let step = 0; step < 4; step++) {
      const height = 0.085 * (step + 1);
      place('paving', x, height / 2 + 0.19, z - step * 0.16, width, height, 0.29);
    }
  }

  place('base', 0, -0.36, 0, 15.9, 0.53, 10.5);
  place('baseEdge', 0, -0.08, 0, 15.65, 0.16, 10.24);
  place('ground', 0, 0.1, 0, 15.32, 0.2, 9.94);
  place('paving', 0, 0.21, 0.25, 7.25, 0.055, 9.06);
  place('paving', 0, 0.22, 1.85, 2.62, 0.09, 2.62, 0, 'disk');
  place('lawn', 0, 0.27, 1.85, 2.21, 0.1, 2.21, 0, 'disk');
  place('lawnLight', 0, 0.322, 1.85, 2.05, 0.014, 2.05, 0, 'disk');

  block({ x: -0.45, z: -2.42, width: 5.6, depth: 3.92, height: 3.7, arches: 6 });
  block({ x: -5.19, z: -0.73, width: 3.28, depth: 5.12, height: 3.15, arches: 4 });
  block({ x: 3.76, z: -2.79, width: 2.43, depth: 2.86, height: 5.96, tower: true });
  block({ x: 5.32, z: 0.87, width: 3.55, depth: 4.55, height: 2.75, arches: 4 });
  skylight(-0.45, -2.57, 4.14, 3.35, 2.04);
  skylight(-5.19, -1.3, 3.58, 2.3, 2.36);
  place('roof', 3.76, 6.66, -2.79, 1.82, 0.53, 2.3);
  place('reveal', 3.76, 6.96, -2.79, 1.9, 0.12, 2.37);
  for (let slat = 0; slat < 10; slat++) {
    place('plaster', 2.95 + slat * 0.18, 6.67, -1.61, 0.055, 0.49, 0.07);
  }
  steps(-0.45, 0.01, 4.05);
  steps(-5.19, 2.35, 2.1);
  steps(5.32, 3.54, 2.15);
  steps(0, 4.7, 2.76);

  const trees = [
    [-6.62, 3.51, 0.89], [-3.43, 2.82, 0.96], [-2.88, 0.41, 0.88], [2.92, 0.39, 0.96],
    [3.21, 3.56, 0.91], [6.83, 3.72, 1], [6.66, -2.96, 0.92], [-6.55, -3.85, 0.76], [1.88, -4.14, 0.72]
  ];
  trees.forEach(([x, z, size], index) => tree(x, z, size, index));
  for (const side of [-1, 1]) {
    place('lawn', side * 4.84, 0.25, 4.25, 2.75, 0.12, 0.61);
    place('lawn', side * 7.13, 0.25, -0.33, 0.45, 0.12, 5.2);
    for (let index = 0; index < 12; index++) {
      place(index % 2 ? 'leaf' : 'leafLight', side * (3.52 + index * 0.21), 0.45,
        4.22 + Math.sin(index * 1.7) * 0.11, 0.14, 0.17, 0.15, index, 'crown');
    }
    for (const [x, z] of [[2.93, 1.68], [1.8, 4.04]]) {
      place('bench', side * x, 0.48, z, 0.66, 0.08, 0.26, Math.PI / 8 * side);
      place('reveal', side * x, 0.36, z, 0.44, 0.16, 0.16, Math.PI / 8 * side);
    }
  }

  for (const { geometry, material, matrices } of batches.values()) {
    const parts = new InstancedMesh(geometry, material, matrices.length);
    matrices.forEach((matrix, index) => parts.setMatrixAt(index, matrix));
    parts.castShadow = true;
    parts.receiveShadow = true;
    campus.add(parts);
  }

  return {
    campus,
    dispose() {
      for (const part of campus.children) part.dispose();
      for (const geometry of Object.values(geometries)) geometry.dispose();
      for (const material of Object.values(materials)) material.dispose();
    }
  };
}
