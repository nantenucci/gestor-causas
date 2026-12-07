// Chat con Claude dentro de la ficha de una causa del Gestor.
// Lee la ficha, la bitácora y las radicaciones, suma la conversación guardada
// (tabla causa_chat) y responde. Solo para usuarios con sesión iniciada.
import Anthropic from "npm:@anthropic-ai/sdk";
import { createClient } from "npm:@supabase/supabase-js@2";

const URL_SB = Deno.env.get("SUPABASE_URL") ?? "";
const supa = createClient(URL_SB, Deno.env.get("SUPABASE_ANON_KEY") ?? "");
const db = createClient(URL_SB, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "");
const secreto = Deno.env.get("ANTHROPIC_API_KEY") ?? "";
const anthropic = new Anthropic({ apiKey: secreto.match(/sk-ant-[\w-]+/)?.[0] ?? secreto.trim() });

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const responder = (cuerpo: unknown, status = 200) =>
  new Response(JSON.stringify(cuerpo), { status, headers: { ...CORS, "Content-Type": "application/json" } });

async function usuarioLogueado(req: Request) {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const { data, error } = await supa.auth.getUser(token);
  return error ? null : data.user;
}

// Instrucciones fijas (no cambian entre causas: quedan en caché)
const INSTRUCCIONES =
  "Sos el asistente del Estudio Antenucci Penal: el Dr. Néstor Antenucci, abogado penalista en Rosario, Santa Fe, " +
  "que litiga en el fuero provincial (CPPSF, Ley 12.734) y en el federal (CPPF, Ley 27.063; y CPPN, Ley 23.984, en causas viejas). " +
  "Estás dentro de la ficha de UNA causa de su Gestor de Causas y conversás con él (o con su secretaria) sobre esa causa: " +
  "estado, estrategia, teoría del caso, próximos pasos, plazos, qué pedir y a quién, borradores de escritos o mails.\n\n" +
  "Reglas:\n" +
  "- Trabajá con lo que dicen la ficha y la bitácora que te paso. Si un dato no está, decilo y pedilo; no lo supongas.\n" +
  "- No inventes fechas, nombres, números de causa, artículos ni fallos. Si citás un artículo de memoria y no estás seguro del texto, " +
  "marcalo con «(verificar)». No cites jurisprudencia con carátula y fecha salvo que te la den.\n" +
  "- Los plazos que calcules son estimados: decí desde qué fecha contás y si son hábiles o corridos.\n" +
  "- Hablá en castellano rioplatense, directo y concreto, como un colega del estudio. Sin advertencias genéricas ni «consultá a un abogado».\n" +
  "- Respuestas cortas por defecto (viñetas si ayudan). Extendete solo si te piden un escrito, una teoría del caso o un análisis.\n" +
  "- Formato simple: párrafos, viñetas con «-», **negrita** para lo clave. Sin tablas ni títulos con #.\n" +
  "- Si te piden un escrito, armalo completo, listo para copiar, con los datos de la ficha (dejá [ ] donde falte un dato).";

type Fila = Record<string, unknown>;
const t = (v: unknown) => (v === null || v === undefined || v === "" ? "" : String(v));

function contexto(c: Fila, aud: Fila[], rad: Fila[]) {
  const campos: [string, unknown][] = [
    ["N° de causa", c.cuij], ["Carátula", c.caratula], ["Representamos a", c.rol || "Defensa"],
    ["Cliente / defendidos", c.cliente || c.imputado], ["Imputado/s", c.imputado], ["Delito", c.delito],
    ["Código procesal", c.codigo], ["Estado", c.estado], ["Tribunal / Fiscal", c.tribunal], ["OGJ", c.ogj],
    ["Privado de libertad", c.privado], ["Unidad", [c.unidad, c.modulo, c.pabellon].filter(Boolean).join(" · ")],
    ["Codefensor", c.codefensor],
  ];
  let s = "FICHA DE LA CAUSA\n" + campos.filter(([, v]) => t(v)).map(([k, v]) => `${k}: ${t(v)}`).join("\n");
  const cd = c.caratula_datos as Fila | null;
  if (cd && Object.keys(cd).length) s += "\n\nDatos de carátula:\n" + JSON.stringify(cd, null, 1);
  if (t(c.notas)) s += "\n\nNotas de la ficha:\n" + t(c.notas);
  if (rad.length) {
    s += "\n\nRADICACIONES\n" + rad.map((r) =>
      `- ${t(r.fecha)} · ${t(r.organo)} ${t(r.numero)} ${t(r.motivo) ? "· " + t(r.motivo) : ""} ${t(r.detalle) ? "· " + t(r.detalle) : ""}`.trim()
    ).join("\n");
  }
  s += "\n\nBITÁCORA / AGENDA (orden cronológico; [hecho] = ya cumplido, [pendiente] = por hacer)\n";
  s += aud.length
    ? aud.map((a) =>
      `- ${t(a.fecha) || "sin fecha"} [${a.hecho ? "hecho" : "pendiente"}] ${t(a.clase)}${t(a.para) ? " (" + t(a.para) + ")" : ""}: ${t(a.tipo)}` +
      (t(a.notas) ? ` — ${t(a.notas)}` : "")
    ).join("\n")
    : "(vacía)";
  return s;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const user = await usuarioLogueado(req);
    if (!user) return responder({ error: "Tu sesión venció. Volvé a iniciar sesión en el Gestor." }, 401);

    const { causa_id, mensaje, a_fondo } = await req.json();
    // Sonnet para el día a día; Opus solo cuando se pide "Pensar a fondo" (cuesta ~3 veces más)
    const modelo = a_fondo ? "claude-opus-5-5" : "claude-sonnet-5-5";
    const pregunta = String(mensaje ?? "").trim();
    if (!causa_id || !pregunta) return responder({ error: "Falta la causa o el mensaje." }, 400);

    const [causaR, audR, radR, chatR] = await Promise.all([
      db.from("causas").select("*").eq("id", causa_id).single(),
      db.from("audiencias").select("fecha,clase,tipo,notas,hecho,para").eq("causa_id", causa_id).order("fecha", { ascending: true, nullsFirst: true }),
      db.from("radicaciones").select("fecha,organo,numero,motivo,detalle").eq("causa_id", causa_id).order("fecha"),
      db.from("causa_chat").select("rol,texto").eq("causa_id", causa_id).order("id", { ascending: false }).limit(40),
    ]);
    if (causaR.error || !causaR.data) return responder({ error: "No encontré la causa." }, 404);

    // Historial: del más viejo al más nuevo, empezando siempre por un mensaje del usuario
    const hist = (chatR.data ?? []).reverse();
    while (hist.length && hist[0].rol !== "user") hist.shift();

    const hoy = new Intl.DateTimeFormat("es-AR", {
      timeZone: "America/Argentina/Buenos_Aires", weekday: "long", day: "2-digit", month: "2-digit", year: "numeric",
    }).format(new Date());

    const messages: Anthropic.Beta.BetaMessageParam[] = [
      ...hist.map((m) => ({ role: m.rol as "user" | "assistant", content: m.texto as string })),
      { role: "user", content: `(Hoy es ${hoy}.)\n\n${pregunta}` },
    ];

    const r = await anthropic.beta.messages.create({
      model: modelo,
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: a_fondo ? "high" : "medium" },
      system: [
        { type: "text", text: INSTRUCCIONES },
        { type: "text", text: contexto(causaR.data, audR.data ?? [], radR.data ?? []), cache_control: { type: "ephemeral" } },
      ],
      messages,
    });

    if (r.stop_reason === "refusal") {
      return responder({ error: "Claude no pudo responder esa consulta. Probá reformularla." }, 200);
    }
    const respuesta = r.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join("\n").trim();
    if (!respuesta) return responder({ error: "Claude no devolvió respuesta. Probá de nuevo." }, 502);

    const autor = user.email ?? "";
    const { error: errIns } = await db.from("causa_chat").insert([
      { causa_id, rol: "user", texto: pregunta, autor },
      { causa_id, rol: "assistant", texto: respuesta, autor: "claude", modelo: r.model },
    ]);
    if (errIns) console.error("no se guardó el chat:", errIns.message);

    return responder({ respuesta, modelo: r.model, cortada: r.stop_reason === "max_tokens" });
  } catch (e) {
    if (e instanceof Anthropic.RateLimitError) return responder({ error: "Claude está saturado; probá en un minuto." }, 429);
    if (e instanceof Anthropic.APIError) return responder({ error: `Error de Claude (${e.status}): ${e.message}` }, 502);
    return responder({ error: (e as Error).message }, 500);
  }
});
