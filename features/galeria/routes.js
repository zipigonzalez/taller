// Galería del Lab (Persona A): combina los proyectos de la API del Lab con las reacciones
// y los comentarios guardados en PostgreSQL. De `users` solo se lee `id` y `name`.

const TIPOS = ["creativo", "util", "prolijo", "defectuoso", "mal_diseno"];
const PROJECT_ID_RE = /^[a-z0-9][a-z0-9-]{0,38}$/;
const CACHE_MS = 60_000;

function conteoVacio() {
  return Object.fromEntries(TIPOS.map((t) => [t, 0]));
}

// El proyecto del Lab de cada alumno se llama como su usuario de GitHub. Ese usuario sale de la
// tarea de Clase 2 "Tu usuario de GitHub y tu agente" (e5-usuario), donde escribieron algo como
// "maria-lopez, Antigravity": se toma la primera palabra. Solo se usa del lado del servidor
// para calcular es_mio / es_creador; el texto de la tarea nunca se devuelve.
const TAREA_USUARIO_GITHUB = "e5-usuario";

function usuarioGithub(texto) {
  let palabra = String(texto || "").trim().split(/[\s,;]+/)[0] || "";
  palabra = palabra.replace(/^https?:\/\/(www\.)?github\.com\//i, "").replace(/^@/, "").replace(/\/.*$/, "").toLowerCase();
  return PROJECT_ID_RE.test(palabra) ? palabra : null;
}

export default function register({ router, db, needUser, needCourse, wrap, broadcast, labUrl }) {
  const base = String(labUrl || "https://lab.puaj.club").replace(/\/$/, "");

  // Caché en memoria de la lista del Lab (~60 s). Si el Lab falla, se usa lo último que se tenga.
  let cache = null; // { proyectos, at }
  let pedido = null; // promesa en curso, para no pedir dos veces a la vez

  async function pedirAlLab() {
    const res = await fetch(`${base}/api/proyectos`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`El Lab respondió ${res.status}`);
    const data = await res.json();
    const lista = Array.isArray(data?.proyectos) ? data.proyectos : [];
    return lista
      .filter((p) => PROJECT_ID_RE.test(String(p?.id ?? "")))
      .map((p) => ({
        id: p.id,
        titulo: String(p.titulo || p.id).slice(0, 200),
        descripcion: String(p.descripcion || "").slice(0, 1000),
        commits: Number.isFinite(Number(p.commits)) ? Number(p.commits) : 0,
        url: `${base}/p/${p.id}/`,
      }));
  }

  async function proyectosDelLab() {
    if (cache && Date.now() - cache.at < CACHE_MS) return { proyectos: cache.proyectos, sin_conexion: false };
    if (!pedido) {
      pedido = pedirAlLab()
        .then((proyectos) => { cache = { proyectos, at: Date.now() }; })
        .finally(() => { pedido = null; });
    }
    try {
      await pedido;
      return { proyectos: cache.proyectos, sin_conexion: false };
    } catch (e) {
      console.warn("[galeria] No se pudo consultar el Lab:", e.message);
      if (cache) return { proyectos: cache.proyectos, sin_conexion: true };
      return { proyectos: [], sin_conexion: true };
    }
  }

  async function reaccionesDe(projectId, userId) {
    const { rows } = await db.query(
      `select tipo, count(*)::int as total, bool_or(user_id = $2) as mia
       from lab_reacciones where project_id = $1 group by tipo`,
      [projectId, userId]
    );
    const reacciones = conteoVacio();
    const mis_reacciones = [];
    for (const r of rows) {
      if (!TIPOS.includes(r.tipo)) continue;
      reacciones[r.tipo] = r.total;
      if (r.mia) mis_reacciones.push(r.tipo);
    }
    return { reacciones, mis_reacciones };
  }

  // Devuelve un Map user_id -> usuario de GitHub (solo para los ids pedidos).
  async function githubDeUsuarios(userIds) {
    const ids = [...new Set(userIds)];
    const mapa = new Map();
    if (!ids.length) return mapa;
    const { rows } = await db.query(
      `select user_id, content from submissions where task_key = $1 and user_id = any($2::int[])`,
      [TAREA_USUARIO_GITHUB, ids]
    );
    for (const r of rows) {
      const gh = usuarioGithub(r.content);
      if (gh) mapa.set(r.user_id, gh);
    }
    return mapa;
  }

  function validarProjectId(req, res) {
    const projectId = String(req.params.projectId ?? "");
    if (!PROJECT_ID_RE.test(projectId)) {
      res.status(400).json({ error: "Proyecto inválido" });
      return null;
    }
    return projectId;
  }

  // 1. Listar proyectos del Lab con reacciones y comentarios
  router.get("/", needUser, needCourse, wrap(async (req, res) => {
    const { proyectos, sin_conexion } = await proyectosDelLab();

    const [reac, mias, coms] = await Promise.all([
      db.query(`select project_id, tipo, count(*)::int as total from lab_reacciones group by project_id, tipo`),
      db.query(`select project_id, tipo from lab_reacciones where user_id = $1`, [req.user.id]),
      db.query(
        `select c.id, c.project_id, c.texto, c.user_id, u.name as autor, c.created_at
         from lab_comentarios c
         join users u on u.id = c.user_id
         order by c.created_at asc, c.id asc`
      ),
    ]);

    const porProyecto = new Map();
    const de = (id) => {
      if (!porProyecto.has(id)) porProyecto.set(id, { reacciones: conteoVacio(), mis_reacciones: [], comentarios: [] });
      return porProyecto.get(id);
    };
    const github = await githubDeUsuarios([req.user.id, ...coms.rows.map((c) => c.user_id)]);
    const miProyecto = github.get(req.user.id) || null;

    for (const r of reac.rows) if (TIPOS.includes(r.tipo)) de(r.project_id).reacciones[r.tipo] = r.total;
    for (const r of mias.rows) if (TIPOS.includes(r.tipo)) de(r.project_id).mis_reacciones.push(r.tipo);
    for (const c of coms.rows) de(c.project_id).comentarios.push({ ...c, es_creador: github.get(c.user_id) === c.project_id });

    res.set("Cache-Control", "no-store");
    res.json({
      sin_conexion,
      proyectos: proyectos.map((p) => {
        const extra = porProyecto.get(p.id) || { reacciones: conteoVacio(), mis_reacciones: [], comentarios: [] };
        return { ...p, es_mio: p.id === miProyecto, ...extra };
      }),
    });
  }));

  // 2. Dar o quitar una reacción (toggle)
  router.post("/:projectId/reaccion", needUser, needCourse, wrap(async (req, res) => {
    const projectId = validarProjectId(req, res);
    if (!projectId) return;
    const tipo = String(req.body?.tipo ?? "");
    if (!TIPOS.includes(tipo)) return res.status(400).json({ error: "Tipo de reacción inválido" });

    const borrada = await db.query(
      `delete from lab_reacciones where project_id = $1 and user_id = $2 and tipo = $3 returning id`,
      [projectId, req.user.id, tipo]
    );
    let activa = false;
    if (!borrada.rows.length) {
      // En el proyecto propio no se puede votar (sí se puede quitar una reacción vieja, arriba).
      const github = await githubDeUsuarios([req.user.id]);
      if (github.get(req.user.id) === projectId) {
        return res.status(403).json({ error: "No podés reaccionar a tu propio proyecto" });
      }
      await db.query(
        `insert into lab_reacciones (project_id, user_id, tipo) values ($1, $2, $3)
         on conflict (project_id, user_id, tipo) do nothing`,
        [projectId, req.user.id, tipo]
      );
      activa = true;
    }
    const { reacciones, mis_reacciones } = await reaccionesDe(projectId, req.user.id);
    res.json({ ok: true, activa, reacciones, mis_reacciones });
  }));

  // 3. Comentar un proyecto
  router.post("/:projectId/comentarios", needUser, needCourse, wrap(async (req, res) => {
    const projectId = validarProjectId(req, res);
    if (!projectId) return;
    const texto = String(req.body?.texto ?? "").trim();
    if (!texto || texto.length > 400) {
      return res.status(400).json({ error: "Escribí un comentario de hasta 400 caracteres" });
    }
    const { rows } = await db.query(
      `insert into lab_comentarios (project_id, user_id, texto) values ($1, $2, $3)
       returning id, project_id, texto, user_id, created_at`,
      [projectId, req.user.id, texto]
    );
    const github = await githubDeUsuarios([req.user.id]);
    const comentario = { ...rows[0], autor: req.user.name, es_creador: github.get(req.user.id) === projectId };
    broadcast({ name: req.user.name, task: `Galería: comentario en ${projectId}`, kind: "text", content: texto, at: new Date().toISOString() });
    res.status(201).json({ comentario });
  }));

  // 4. Borrar un comentario (solo el autor o el docente)
  router.delete("/comentarios/:id", needUser, needCourse, wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "ID inválido" });
    const { rows } = await db.query("select id, user_id from lab_comentarios where id = $1", [id]);
    const comentario = rows[0];
    if (!comentario) return res.status(404).json({ error: "Comentario no encontrado" });
    if (comentario.user_id !== req.user.id && req.user.role !== "admin") {
      return res.status(403).json({ error: "Solo podés borrar tus propios comentarios" });
    }
    await db.query("delete from lab_comentarios where id = $1", [id]);
    res.json({ ok: true });
  }));
}
