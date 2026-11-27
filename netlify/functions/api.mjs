// Guarda los torneos del Americano en Netlify Blobs.
import { getStore } from '@netlify/blobs';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const config = { path: '/api' };

class Fallo extends Error { constructor(msg, estado = 400) { super(msg); this.estado = estado; } }
const responder = (datos, status = 200) => Response.json(datos, { status, headers: { 'Cache-Control': 'no-store' } });
const huella = s => createHash('sha256').update(s).digest('hex');
const publico = ({ clave, ...t }) => t;
const largo = s => [...s].length;
const comprobarId = id => { if (typeof id !== 'string' || !/^[a-f0-9]{12}$/.test(id)) throw new Fallo('Enlace no válido'); return id; };

function limpiarNombres(lista) {
  if (!Array.isArray(lista) || lista.length < 4 || lista.length > 36) throw new Fallo('Debe haber entre 4 y 36 jugadores');
  const res = lista.map(n => {
    n = typeof n === 'string' ? n.trim() : '';
    if (!n || largo(n) > 30) throw new Fallo('Nombre vacío o demasiado largo');
    return n;
  });
  if (new Set(res).size !== res.length) throw new Fallo('Hay nombres repetidos');
  return res;
}

function validarJornadas(jornadas, n) {
  if (!Array.isArray(jornadas) || jornadas.length < 1 || jornadas.length > 50) throw new Fallo('Número de jornadas no válido');
  return jornadas.map(j => {
    if (!j || !Array.isArray(j.partidos) || j.partidos.length < 1 || j.partidos.length > 9) throw new Fallo('Jornada no válida');
    const usados = new Set();
    const partidos = j.partidos.map(p => {
      if (!p || !Array.isArray(p.j) || p.j.length !== 4) throw new Fallo('Partido no válido');
      for (const i of p.j) {
        if (!Number.isInteger(i) || i < 0 || i >= n || usados.has(i)) throw new Fallo('Partido no válido');
        usados.add(i);
      }
      return { j: [...p.j], r: null };
    });
    return { partidos, descansan: [...Array(n).keys()].filter(i => !usados.has(i)) };
  });
}

function validarPuntos(p) {
  if (p === undefined) return { v: 3, e: 2, d: 0 };
  if (!p || ![p.v, p.e, p.d].every(x => Number.isInteger(x) && x >= 0 && x <= 99))
    throw new Fallo('Los puntos deben ser números enteros entre 0 y 99');
  return { v: p.v, e: p.e, d: p.d };
}

function exigirAdmin(t, entrada) {
  const dada = Buffer.from(huella(typeof entrada.clave === 'string' ? entrada.clave : ''));
  if (!timingSafeEqual(dada, Buffer.from(t.clave))) throw new Fallo('Solo el organizador puede hacer esto', 403);
}

// La contraseña para crear torneos se configura en Netlify (variable CLAVE_CREAR).
async function exigirContrasena(dada) {
  const buena = process.env.CLAVE_CREAR;
  if (!buena) throw new Fallo('Falta configurar la variable CLAVE_CREAR en Netlify y volver a publicar', 503);
  const iguales = typeof dada === 'string' && timingSafeEqual(Buffer.from(huella(dada)), Buffer.from(huella(buena)));
  if (!iguales) {
    await new Promise(r => setTimeout(r, 800)); // frena los intentos repetidos
    throw new Fallo('Contraseña incorrecta', 401);
  }
}

const cambios = {
  resultado(t, e) {
    if (t.cerrado) throw new Fallo('El torneo está cerrado', 409);
    const m = Number.isInteger(e.jornada) && Number.isInteger(e.partido) ? t.jornadas[e.jornada]?.partidos[e.partido] : null;
    if (!m) throw new Fallo('Partido no encontrado');
    const r = e.r ?? null;
    if (![null, 'A', 'B', 'E'].includes(r)) throw new Fallo('Resultado no válido');
    // Si otro jugador lo ha cambiado mientras tanto, no se pisa su resultado.
    if (m.r !== (e.antes ?? null) && m.r !== r) throw new Fallo('Otra persona acaba de cambiar este resultado. Revísalo.', 409);
    m.r = r;
  },
  nombres(t, e) {
    exigirAdmin(t, e);
    const n = limpiarNombres(e.jugadores);
    if (n.length !== t.jugadores.length) throw new Fallo('No se puede cambiar el número de jugadores');
    t.jugadores = n;
  },
  cerrar(t, e) {
    exigirAdmin(t, e);
    t.cerrado = !!e.cerrado;
  },
};

// Solo escribe si nadie ha guardado desde que se leyó; si no, vuelve a intentarlo.
async function modificar(almacen, id, cambio, entrada) {
  for (let intento = 0; intento < 25; intento++) {
    const actual = await almacen.getWithMetadata(id, { type: 'json' });
    if (!actual) throw new Fallo('Torneo no encontrado', 404);
    const t = actual.data;
    cambio(t, entrada);
    t.version++;
    const { modified } = await almacen.setJSON(id, t, { onlyIfMatch: actual.etag });
    if (modified) return responder({ torneo: publico(t) });
    await new Promise(r => setTimeout(r, 30 + Math.random() * 150));
  }
  throw new Fallo('Hay muchas personas guardando a la vez. Inténtalo otra vez.', 503);
}

export default async req => {
  try {
    const almacen = getStore({ name: 'torneos', consistency: 'strong' });

    if (req.method === 'GET') {
      const q = new URL(req.url).searchParams;
      const t = await almacen.get(comprobarId(q.get('t')), { type: 'json' });
      if (!t) throw new Fallo('Torneo no encontrado', 404);
      if (Number(q.get('v')) === t.version) return responder({ sinCambios: true });
      return responder({ torneo: publico(t) });
    }
    if (req.method !== 'POST') throw new Fallo('Método no permitido', 405);

    const cuerpo = await req.text();
    if (cuerpo.length > 100000) throw new Fallo('Petición demasiado grande', 413);
    let e;
    try { e = JSON.parse(cuerpo); } catch { throw new Fallo('Petición no válida'); }
    if (!e || typeof e.accion !== 'string') throw new Fallo('Petición no válida');

    if (e.accion === 'acceso') {
      await exigirContrasena(e.contrasena);
      return responder({ ok: true });
    }
    if (e.accion === 'crear') {
      await exigirContrasena(e.contrasena);
      const jugadores = limpiarNombres(e.jugadores);
      const jornadas = validarJornadas(e.jornadas, jugadores.length);
      const nombre = typeof e.nombre === 'string' ? e.nombre.trim() : '';
      if (largo(nombre) > 60) throw new Fallo('Nombre del torneo demasiado largo');
      const puntos = validarPuntos(e.puntos);
      const id = randomBytes(6).toString('hex');
      const clave = randomBytes(12).toString('hex');
      const t = { id, clave: huella(clave), version: 1, nombre: nombre || 'Americano', jugadores, jornadas, puntos, cerrado: false, creado: Date.now() };
      const { modified } = await almacen.setJSON(id, t, { onlyIfNew: true });
      if (!modified) throw new Fallo('No se pudo crear el torneo. Inténtalo otra vez.', 503);
      return responder({ torneo: publico(t), clave });
    }
    if (e.accion === 'lista') {
      await exigirContrasena(e.contrasena);
      const { blobs } = await almacen.list();
      const torneos = [];
      for (let i = 0; i < blobs.length; i += 20) {
        const grupo = await Promise.all(blobs.slice(i, i + 20).map(b => almacen.get(b.key, { type: 'json' })));
        for (const t of grupo) if (t) torneos.push({ id: t.id, nombre: t.nombre, jugadores: t.jugadores.length, creado: t.creado || 0, cerrado: t.cerrado });
      }
      return responder({ torneos: torneos.sort((a, b) => b.creado - a.creado) });
    }
    if (e.accion === 'eliminar') {
      // Puede borrar el organizador del torneo o quien tenga la contraseña general.
      const id = comprobarId(e.t);
      const porContrasena = typeof e.contrasena === 'string';
      if (porContrasena) await exigirContrasena(e.contrasena);
      const t = await almacen.get(id, { type: 'json' });
      if (!t) throw new Fallo('Torneo no encontrado', 404);
      if (!porContrasena) exigirAdmin(t, e);
      await almacen.delete(id);
      return responder({ ok: true });
    }
    if (!Object.hasOwn(cambios, e.accion)) throw new Fallo('Acción desconocida');
    return await modificar(almacen, comprobarId(e.t), cambios[e.accion], e);
  } catch (err) {
    if (err instanceof Fallo) return responder({ error: err.message }, err.estado);
    console.error(err);
    return responder({ error: 'Error del servidor' }, 500);
  }
};
