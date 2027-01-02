import { initializeApp } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js";
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  onAuthStateChanged,
  setPersistence,
  browserLocalPersistence
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";
import {
  getFirestore,
  doc,
  getDoc,
  setDoc,
  deleteField,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { firebaseConfig, ALLOWED_EMAIL } from "./config.js";
import { BLOCOS, ITENS, QUESTOES, CODIGO_ANTIGO_PARA_NOVO } from "./questions.js";

const LETRAS = ["a", "b", "c", "d", "e"];
// Classificação do acerto: só nas acertadas, depois de conferir, para separar
// domínio de falso positivo (dúvida, chute ou questão fácil demais).
const CLASSIFICACOES = [
  { id: "sabia", rotulo: "Sabia/domino", cor: "#137333" },
  { id: "duvida-pontual", rotulo: "Dúvida pontual", cor: "#d9b400" },
  { id: "muita-duvida", rotulo: "Muita dúvida", cor: "#e8590c" },
  { id: "chute", rotulo: "Chute", cor: "#b3261e" },
  { id: "facil", rotulo: "Fácil demais", cor: "#546e7a" }
];
// Compatibilidade: a classificação antiga "duvida" (4 botões) conta como
// "Dúvida pontual". O valor salvo não é reescrito; só a leitura normaliza,
// para não tocar no progresso já gravado (local/Firebase).
function normalizarClassificacao(id) {
  return id === "duvida" ? "duvida-pontual" : (id || null);
}
function rotuloClassificacao(id) {
  const c = CLASSIFICACOES.find((x) => x.id === normalizarClassificacao(id));
  return c ? c.rotulo : null;
}
const BLOCO_DO_ITEM = Object.fromEntries(ITENS.map((i) => [i.num, String(i.bloco)]));
function blocoDaQuestao(q) { return BLOCO_DO_ITEM[q.item] || q.item.split(".")[0]; }
function nomeBloco(n) { return (BLOCOS[n] && (BLOCOS[n][2] || BLOCOS[n][0])) || `Bloco ${n}`; }
const gate = document.getElementById("auth-gate");
const appEl = document.getElementById("app");
const loginBtn = document.getElementById("login-google");
const authStatus = document.getElementById("auth-status");
const authErro = document.getElementById("auth-erro");
const syncStatus = document.getElementById("sync-status");

let auth = null;
let db = null;
let usuario = null;
let estado = {}; // codigo -> {s, c, ok, t, cls?, obs?} (cls só nas acertadas classificadas; obs = observação da questão)
// Rascunhos de observação ainda não confirmados: digitar não grava nada
// (nem local, nem Firebase); só o botão Salvar/Enter grava o campo obs.
const rascunhosObs = new Map();
window.addEventListener("beforeunload", (e) => {
  if (rascunhosObs.size) { e.preventDefault(); e.returnValue = ""; }
});
let montado = false;
let timerSalvar = null;
let ultimoHashSalvo = "";
let salvando = false;
let pendente = false;
// Códigos antigos encontrados no progresso salvo: precisam ser apagados do
// Firestore na próxima gravação, senão o merge os manteria e a marcação
// antiga ressuscitaria depois de um "tentar de novo"/"recomeçar tudo".
let codigosAntigosParaApagar = new Set();

// Migra chaves de progresso do código antigo para o novo, sem perder nada:
// chave desconhecida é preservada como está; se antigo e novo coexistem
// (ex.: outro aparelho ainda na versão velha), vence o carimbo t mais recente.
function migrarEstado(bruto) {
  const migrado = {};
  if (!bruto || typeof bruto !== "object") return migrado;
  Object.entries(bruto).forEach(([codigo, valor]) => {
    const novo = CODIGO_ANTIGO_PARA_NOVO[codigo];
    if (novo) codigosAntigosParaApagar.add(codigo);
    const chave = novo || codigo;
    const atual = migrado[chave];
    if (!atual || (valor?.t || 0) > (atual.t || 0)
      || ((valor?.t || 0) === (atual.t || 0) && valor?.c && !atual.c)) {
      migrado[chave] = valor;
    }
  });
  return migrado;
}

function configurado() {
  return firebaseConfig.apiKey !== "COLE_AQUI"
    && firebaseConfig.projectId !== "SEU-PROJETO"
    && ALLOWED_EMAIL !== "seu-email@gmail.com";
}

function chaveCache() {
  return usuario ? `ineditas-perfil4:${usuario.uid}` : "ineditas-perfil4:anon";
}

function lerCache() {
  try {
    return JSON.parse(localStorage.getItem(chaveCache()) || "{}");
  } catch {
    return {};
  }
}

function gravarCache() {
  try {
    localStorage.setItem(chaveCache(), JSON.stringify(estado));
  } catch {
    // Cache local é só economia/conforto; o Firestore continua sendo a fonte.
  }
}

function hashEstado() {
  return JSON.stringify(estado);
}

function marcarSync(texto) {
  if (syncStatus) syncStatus.textContent = texto;
}

// Economia de cota (Spark):
// - nenhuma leitura em tempo real (sem listener em tempo real);
// - 1 leitura do documento de progresso ao entrar;
// - escrita agrupada com debounce, só se algo mudou;
// - cache local para abrir rápido e não reler o banco à toa.
function agendarSalvar() {
  gravarCache();
  if (!usuario || !db) return;
  if (hashEstado() === ultimoHashSalvo && codigosAntigosParaApagar.size === 0) return;
  marcarSync("Alterações aguardando salvamento…");
  clearTimeout(timerSalvar);
  timerSalvar = setTimeout(salvarAgora, 2500);
}

async function salvarAgora() {
  if (!usuario || !db) return;
  const hash = hashEstado();
  if (hash === ultimoHashSalvo && codigosAntigosParaApagar.size === 0) return;
  if (salvando) {
    pendente = true;
    return;
  }
  salvando = true;
  marcarSync("Salvando progresso…");
  const apagar = [...codigosAntigosParaApagar];
  try {
    const ref = doc(db, "users", usuario.uid, "progress", "main");
    const answers = { ...estado };
    apagar.forEach((codigo) => { answers[codigo] = deleteField(); });
    await setDoc(ref, {
      email: usuario.email,
      answers,
      updatedAt: serverTimestamp()
    }, { merge: true });
    ultimoHashSalvo = hash;
    apagar.forEach((codigo) => codigosAntigosParaApagar.delete(codigo));
    marcarSync("Progresso salvo na sua conta.");
  } catch (e) {
    console.error(e);
    marcarSync("Não consegui salvar agora; ficou guardado neste navegador.");
  } finally {
    salvando = false;
    if (pendente) {
      pendente = false;
      agendarSalvar();
    }
  }
}

async function carregarProgresso() {
  const cache = lerCache();
  estado = migrarEstado(cache);
  try {
    const ref = doc(db, "users", usuario.uid, "progress", "main");
    const snap = await getDoc(ref); // única leitura por login
    const remoto = migrarEstado(snap.exists() ? (snap.data().answers || {}) : {});
    // Mescla por questão usando o carimbo t: vence o mais recente.
    const codigos = new Set([...Object.keys(remoto), ...Object.keys(estado)]);
    const mesclado = {};
    codigos.forEach((codigo) => {
      const r = remoto[codigo];
      const l = estado[codigo];
      if (r && l) mesclado[codigo] = (l.t || 0) > (r.t || 0) ? l : r;
      else mesclado[codigo] = r || l;
    });
    estado = mesclado;
    ultimoHashSalvo = JSON.stringify(remoto);
    gravarCache(); // cache já regravado só com códigos novos
    marcarSync("Progresso carregado da sua conta.");
    // Grava se algo mudou na mescla ou se há código antigo para apagar do banco.
    if (hashEstado() !== ultimoHashSalvo || codigosAntigosParaApagar.size > 0) agendarSalvar();
  } catch (e) {
    console.error(e);
    marcarSync("Usando o progresso guardado neste navegador.");
  }
}

function md(texto) {
  let t = String(texto || "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  t = t.replace(/`([^`]+)`/g, "<code>$1</code>");
  t = t.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  t = t.replace(/\*([^*]+)\*/g, "<em>$1</em>");
  t = t.replace(/(https?:\/\/[^\s)]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
  t = t.replace(/\n/g, "<br>");
  return t;
}

function el(tag, classe, texto) {
  const e = document.createElement(tag);
  if (classe) e.className = classe;
  if (texto != null) e.textContent = texto;
  return e;
}

function estadoQuestao(q) {
  return estado[q.codigo] || { s: -1, c: false, ok: false, t: 0 };
}

function definirEstado(q, patch) {
  estado[q.codigo] = { ...estadoQuestao(q), ...patch, t: Date.now() };
  agendarSalvar();
}

function filtrarAssunto(num, botao) {
  document.querySelectorAll(".aba-assunto").forEach((b) => b.classList.remove("ativa"));
  if (botao) botao.classList.add("ativa");
  const blocoAlvo = num ? BLOCO_DO_ITEM[num] : null;
  document.querySelectorAll("section.item").forEach((sec) => {
    sec.style.display = !num || sec.dataset.item === num ? "" : "none";
  });
  document.querySelectorAll(".divisor-bloco").forEach((div) => {
    div.style.display = !num || div.dataset.bloco === blocoAlvo ? "" : "none";
  });
  if (num) document.getElementById(`item-${num.replaceAll(".", "-")}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
}

function montar() {
  if (montado) {
    QUESTOES.forEach(aplicarEstado);
    atualizarPlacar();
    return;
  }
  montado = true;
  montarTemaEstatisticas();
  const nav = document.getElementById("nav-blocos");
  const caixa = document.getElementById("questoes");
  Object.keys(BLOCOS).forEach((n) => {
    const qtd = QUESTOES.filter((q) => blocoDaQuestao(q) === n).length;
    const link = el("a", null, `${nomeBloco(n)} · ${qtd}`);
    link.href = `#bloco-${n}`;
    nav.appendChild(link);
  });

  Object.keys(BLOCOS).forEach((n) => {
    const itensBloco = ITENS.filter((i) => String(i.bloco) === n && QUESTOES.some((q) => q.item === i.num));
    if (!itensBloco.length) return;
    const divisor = el("div", "divisor-bloco");
    divisor.id = `bloco-${n}`;
    divisor.dataset.bloco = n;
    divisor.appendChild(el("h2", null, BLOCOS[n][0]));
    divisor.appendChild(el("p", null, BLOCOS[n][1]));
    const pills = el("div", "itens-bloco");
    const todas = el("button", "aba-assunto ativa", "Todas");
    todas.type = "button";
    todas.addEventListener("click", () => filtrarAssunto(null, todas));
    pills.appendChild(todas);
    itensBloco.forEach((i) => {
      const qtd = QUESTOES.filter((q) => q.item === i.num).length;
      const b = el("button", "aba-assunto", `${i.titulo} (${qtd})`);
      b.type = "button";
      b.addEventListener("click", () => filtrarAssunto(i.num, b));
      pills.appendChild(b);
    });
    divisor.appendChild(pills);
    caixa.appendChild(divisor);
    itensBloco.forEach((item) => {
      const questoesItem = QUESTOES.filter((q) => q.item === item.num);
      const secao = el("section", "item");
      secao.id = `item-${item.num.replaceAll(".", "-")}`;
      secao.dataset.item = item.num;
      secao.dataset.bloco = n;
      const h2 = el("h2");
      h2.appendChild(document.createTextNode(item.titulo));
      secao.appendChild(h2);
      secao.appendChild(el("p", "edital",
        questoesItem.length === 1 ? "1 questão inédita neste item." : `${questoesItem.length} questões inéditas neste item.`));
      questoesItem.forEach((q) => secao.appendChild(montarQuestao(q)));
      caixa.appendChild(secao);
    });
  });

  document.getElementById("busca-codigo").addEventListener("submit", (ev) => {
    ev.preventDefault();
    const bruto = document.getElementById("campo-codigo").value.trim().toUpperCase();
    const erro = document.getElementById("busca-erro");
    // Aceita código novo com ou sem espaço/hífen após a sigla (CONT 1.2-01,
    // CONT1.2-01, CONT-1.2-01) e também o código antigo (LAC-CONT-04).
    const semEspaco = bruto.replace(/\s+/g, "");
    const novo = (CODIGO_ANTIGO_PARA_NOVO[semEspaco] || semEspaco).replace(/\s+/g, "");
    const q = QUESTOES.find((x) => x.codigo.replace(/\s+/g, "") === novo
      || x.codigo.replace(/\s+/g, "") === novo.replace(/^([A-Z]+)-/, "$1"));
    if (!q) {
      erro.textContent = bruto ? `Código ${bruto} não está na página.` : "Digite o código, por exemplo CONT 1.2-01.";
      return;
    }
    erro.textContent = "";
    document.getElementById(q.ancora)?.scrollIntoView({ behavior: "smooth", block: "start" });
    history.replaceState(null, "", `#${q.ancora}`);
  });

  document.getElementById("reiniciar-tudo").addEventListener("click", () => {
    if (!confirm("Apagar todas as marcações, classificações e observações e recomeçar?")) return;
    estado = {};
    rascunhosObs.clear();
    QUESTOES.forEach(aplicarEstado);
    atualizarPlacar();
    agendarSalvar();
    window.scrollTo({ top: 0, behavior: "smooth" });
  });

  QUESTOES.forEach(aplicarEstado);
  atualizarPlacar();
  if (location.hash) {
    const alvo = document.getElementById(location.hash.slice(1));
    if (alvo) setTimeout(() => alvo.scrollIntoView(), 80);
  }
}

function montarQuestao(q) {
  const art = el("article", "questao");
  art.id = q.ancora;
  const topo = el("div", "q-topo");
  topo.appendChild(el("span", "codigo", `Questão inédita ${q.codigo}`));
  topo.appendChild(el("span", "rotulo", "Muse · estilo FGV"));
  art.appendChild(topo);
  const enun = el("p", "enunciado");
  enun.innerHTML = md(q.enunciado);
  art.appendChild(enun);

  const grupo = el("div", "alternativas");
  grupo.setAttribute("role", "radiogroup");
  const botoes = q.alternativas.map((texto, i) => {
    const b = el("button", "alt");
    b.type = "button";
    b.setAttribute("role", "radio");
    b.setAttribute("aria-checked", "false");
    b.appendChild(el("span", "letra", LETRAS[i]));
    const rot = el("span");
    rot.innerHTML = md(texto);
    b.appendChild(rot);
    b.addEventListener("click", () => {
      if (estadoQuestao(q).c) return;
      definirEstado(q, { s: i });
      aplicarEstado(q);
    });
    grupo.appendChild(b);
    return b;
  });
  art.appendChild(grupo);

  const acoes = el("div", "acoes");
  const conferir = el("button", "conferir", "Conferir");
  conferir.type = "button";
  const dica = el("span", "dica");
  const refazer = el("button", "refazer", "Tentar de novo");
  refazer.type = "button";
  refazer.hidden = true;
  acoes.append(conferir, dica, refazer);
  art.appendChild(acoes);
  const resultado = el("div");
  art.appendChild(resultado);

  conferir.addEventListener("click", () => {
    const st = estadoQuestao(q);
    if (st.c || st.s < 0) return;
    definirEstado(q, { c: true, ok: st.s === q.gabarito });
    aplicarEstado(q);
    atualizarPlacar();
  });
  refazer.addEventListener("click", () => {
    // Tentar de novo limpa marcação e classificação, mas preserva a
    // observação já salva da questão (e grava o estado limpo, para o
    // merge do Firestore não ressuscitar a tentativa antiga).
    const obsSalva = estadoQuestao(q).obs;
    estado[q.codigo] = { s: -1, c: false, ok: false, cls: null, t: Date.now() };
    if (obsSalva) estado[q.codigo].obs = obsSalva;
    agendarSalvar();
    aplicarEstado(q);
    atualizarPlacar();
  });

  art._partes = { botoes, conferir, dica, refazer, resultado };
  return art;
}

// Botões de classificação do acerto. Um clique salva (campo cls junto ao
// estado da questão, mesmo salvamento agrupado local+Firebase); clicar na
// mesma opção desmarca (cls: null, para o merge do Firestore não ressuscitar
// o valor antigo); clicar em outra troca.
function montarClassificacao(q) {
  const bloco = el("div", "classificacao");
  const titulo = el("p", "classificacao-titulo", "Como foi esse acerto?");
  titulo.appendChild(el("small", null, "Classifique para separar domínio de falso positivo. Toque de novo na mesma opção para desmarcar."));
  bloco.appendChild(titulo);
  const grupo = el("div", "classificacao-botoes");
  grupo.setAttribute("role", "group");
  grupo.setAttribute("aria-label", "Classificação do acerto");
  const botoes = CLASSIFICACOES.map((c) => {
    const b = el("button", `cls-btn cls-${c.id}`, c.rotulo);
    b.type = "button";
    b.setAttribute("aria-pressed", "false");
    b.addEventListener("click", () => {
      const atual = normalizarClassificacao(estadoQuestao(q).cls);
      definirEstado(q, { cls: atual === c.id ? null : c.id });
      pintar();
      atualizarPlacar();
    });
    grupo.appendChild(b);
    return b;
  });
  function pintar() {
    const atual = normalizarClassificacao(estadoQuestao(q).cls);
    botoes.forEach((b, i) => {
      const sel = CLASSIFICACOES[i].id === atual;
      b.classList.toggle("selecionada", sel);
      b.setAttribute("aria-pressed", sel ? "true" : "false");
    });
  }
  pintar();
  bloco.appendChild(grupo);
  return bloco;
}

// Observação por questão: aparece depois de conferir (acertada ou errada),
// para anotar o ponto da dúvida/erro. Salva só ao confirmar (botão Salvar,
// sempre visível, ou Enter; Shift+Enter quebra linha; Esc volta ao texto
// salvo) — digitar não grava nem sincroniza nada, como na gestão.
function montarObservacao(q) {
  const bloco = el("div", "obs-questao");
  const idCampo = `obs-${q.ancora}`;
  const titulo = el("label", "obs-questao-titulo", "Observação desta questão");
  titulo.htmlFor = idCampo;
  titulo.appendChild(el("small", null, "Anote o ponto da dúvida ou do erro. Salva só ao confirmar: botão Salvar ou Enter (Shift+Enter quebra linha, Esc desfaz)."));
  bloco.appendChild(titulo);
  const linha = el("div", "obs-questao-linha");
  const campo = el("textarea", "obs-questao-campo");
  campo.id = idCampo;
  campo.rows = 2;
  campo.placeholder = "Ex.: confundi X com Y; dúvida pontual em…";
  campo.setAttribute("aria-label", `Observação da questão ${q.codigo} (salva ao confirmar)`);
  const salvar = el("button", "obs-questao-salvar", "Salvar");
  salvar.type = "button";
  salvar.disabled = true;
  salvar.setAttribute("aria-label", `Salvar observação da questão ${q.codigo}`);
  linha.append(campo, salvar);
  bloco.appendChild(linha);

  const textoSalvo = () => estadoQuestao(q).obs || "";
  campo.value = rascunhosObs.has(q.codigo) ? rascunhosObs.get(q.codigo) : textoSalvo();
  let timerSalvo = null;
  function pintar() {
    const suja = campo.value !== textoSalvo();
    bloco.classList.toggle("dirty", suja);
    if (suja) bloco.classList.remove("salvo");
    salvar.disabled = !suja;
    if (suja) salvar.textContent = "Salvar";
    return suja;
  }
  function confirmar() {
    if (campo.value === textoSalvo()) return;
    definirEstado(q, { obs: campo.value });
    rascunhosObs.delete(q.codigo);
    pintar();
    bloco.classList.add("salvo");
    salvar.disabled = true;
    salvar.textContent = "Salvo ✓";
    clearTimeout(timerSalvo);
    timerSalvo = setTimeout(() => {
      bloco.classList.remove("salvo");
      salvar.textContent = "Salvar";
    }, 1100);
  }
  campo.addEventListener("input", () => {
    if (pintar()) rascunhosObs.set(q.codigo, campo.value);
    else rascunhosObs.delete(q.codigo);
  });
  campo.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); confirmar(); }
    else if (e.key === "Escape") {
      campo.value = textoSalvo();
      rascunhosObs.delete(q.codigo);
      pintar();
    }
  });
  salvar.addEventListener("click", confirmar);
  pintar();
  return bloco;
}

function aplicarEstado(q) {
  const art = document.getElementById(q.ancora);
  if (!art?._partes) return;
  const { botoes, conferir, dica, refazer, resultado } = art._partes;
  const st = estadoQuestao(q);
  botoes.forEach((b, j) => {
    b.disabled = !!st.c;
    b.classList.toggle("selecionada", !st.c && st.s === j);
    b.classList.toggle("correta", !!st.c && j === q.gabarito);
    b.classList.toggle("errada", !!st.c && j === st.s && j !== q.gabarito);
    b.setAttribute("aria-checked", st.s === j ? "true" : "false");
  });
  conferir.disabled = !!st.c || st.s < 0;
  conferir.textContent = st.c ? "Conferida" : "Conferir";
  dica.textContent = st.c ? "" : (st.s >= 0
    ? `Você marcou a letra ${LETRAS[st.s]}. Confira quando estiver seguro.`
    : "Marque uma alternativa para conferir.");
  refazer.hidden = !st.c;
  resultado.innerHTML = "";
  if (st.c) {
    const res = el("div", `resultado ${st.ok ? "acertou" : "errou"}`);
    res.setAttribute("role", "status");
    res.appendChild(el("p", "veredito", st.ok
      ? `Você acertou — gabarito: ${LETRAS[q.gabarito]}.`
      : `Não foi dessa vez — você marcou ${LETRAS[st.s]}, gabarito: ${LETRAS[q.gabarito]}.`));
    const com = el("p", "comentario");
    com.appendChild(el("strong", null, "Gabarito comentado: "));
    const texto = el("span");
    texto.innerHTML = md(q.comentario);
    com.appendChild(texto);
    res.appendChild(com);
    if (st.ok) res.appendChild(montarClassificacao(q));
    res.appendChild(montarObservacao(q));
    resultado.appendChild(res);
  }
}

      function textoPuro(texto) {
        return String(texto || "")
          .replace(/\*\*([^*]+)\*\*/g, "$1")
          .replace(/\*([^*]+)\*/g, "$1")
          .replace(/`([^`]+)`/g, "$1")
          .trim();
      }

      function tituloItem(num) {
        var item = ITENS.filter(function (i) { return i.num === num; })[0];
        return item ? item.titulo : "";
      }

      function calcularEstatisticas() {
        var geral = { total: QUESTOES.length, conferidas: 0, acertos: 0, erros: 0 };
        var porClassificacao = { semClassificacao: 0 };
        CLASSIFICACOES.forEach(function (c) { porClassificacao[c.id] = 0; });
        var porBloco = {};
        var porItem = {};
        ITENS.forEach(function (i) { porItem[i.num] = { total: 0, conferidas: 0, acertos: 0, erros: 0 }; });
        Object.keys(BLOCOS).forEach(function (n) {
          porBloco[n] = { total: 0, conferidas: 0, acertos: 0, erros: 0 };
        });
        QUESTOES.forEach(function (q) {
          var bloco = blocoDaQuestao(q);
          if (!porBloco[bloco]) porBloco[bloco] = { total: 0, conferidas: 0, acertos: 0, erros: 0 };
          porBloco[bloco].total++;
          if (!porItem[q.item]) porItem[q.item] = { total: 0, conferidas: 0, acertos: 0, erros: 0 };
          porItem[q.item].total++;
          const st = estadoQuestao(q);
          if (st.c) {
            geral.conferidas++; porBloco[bloco].conferidas++; porItem[q.item].conferidas++;
            if (st.ok) {
              geral.acertos++; porBloco[bloco].acertos++; porItem[q.item].acertos++;
              var clsNorm = normalizarClassificacao(st.cls);
              if (clsNorm && porClassificacao[clsNorm] != null) porClassificacao[clsNorm]++;
              else porClassificacao.semClassificacao++;
            }
            else { geral.erros++; porBloco[bloco].erros++; porItem[q.item].erros++; }
          }
        });
        return { geral: geral, porBloco: porBloco, porItem: porItem, porClassificacao: porClassificacao };
      }

      function pct(acertos, conferidas) {
        return conferidas ? Math.round((acertos / conferidas) * 100) + "%" : "—";
      }

      function escHtml(t) {
        return String(t || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      }

      function atualizarEstatisticas() {
        var stats = calcularEstatisticas();
        var g = stats.geral;
        var restantes = g.total - g.conferidas;
        document.getElementById("estatisticas-geral").innerHTML =
          "Conferidas: <strong>" + g.conferidas + " de " + g.total + "</strong> · " +
          "<span class=\"ok\">" + g.acertos + (g.acertos === 1 ? " acerto" : " acertos") + "</span> · " +
          "<span class=\"erro\">" + g.erros + (g.erros === 1 ? " erro" : " erros") + "</span> · " +
          restantes + (restantes === 1 ? " restante" : " restantes") + " · " +
          "aproveitamento nas conferidas: <strong>" + pct(g.acertos, g.conferidas) + "</strong>";
        var pc = stats.porClassificacao;
        document.getElementById("estatisticas-classificacao").innerHTML = g.acertos === 0
          ? "Classificação dos acertos: nenhuma acertada ainda."
          : "Classificação dos acertos: " + CLASSIFICACOES.map(function (c) {
              return "<span class=\"cls-ponto\" style=\"background:" + c.cor + "\"></span>" +
                c.rotulo + " <strong>" + pc[c.id] + "</strong>";
            }).join(" · ") +
            " · sem classificar <strong>" + pc.semClassificacao + "</strong>";
        var html = "<table><thead><tr><th>Bloco</th><th>Conferidas</th><th>Acertos</th><th>Erros</th><th>% acerto</th></tr></thead><tbody>";
        Object.keys(BLOCOS).forEach(function (n) {
          var b = stats.porBloco[n];
          html += "<tr><td>" + nomeBloco(n) + "</td><td>" + b.conferidas + "/" + b.total + "</td><td>" +
            b.acertos + "</td><td>" + b.erros + "</td><td>" + pct(b.acertos, b.conferidas) + "</td></tr>";
        });
        html += "</tbody></table>";
        document.getElementById("estatisticas-blocos").innerHTML = html;
        var htmlAssuntos = "";
        Object.keys(BLOCOS).forEach(function (n) {
          var itensBloco = ITENS.filter(function (i) {
            return String(i.bloco) === n && stats.porItem[i.num] && stats.porItem[i.num].total > 0;
          });
          if (!itensBloco.length) return;
          htmlAssuntos += "<h4 class=\"estatisticas-assuntos-materia\">" + escHtml(BLOCOS[n][0]) + "</h4>";
          htmlAssuntos += "<table><thead><tr><th>Assunto</th><th>Feitas</th><th>Acertos</th><th>Erros</th><th>% acerto</th></tr></thead><tbody>";
          itensBloco.forEach(function (i) {
            var a = stats.porItem[i.num];
            htmlAssuntos += "<tr" + (a.conferidas ? "" : " class=\"sem-feitas\"") + "><td>" + escHtml(i.titulo) +
              "</td><td>" + a.conferidas + "/" + a.total + "</td><td>" + a.acertos + "</td><td>" + a.erros +
              "</td><td>" + pct(a.acertos, a.conferidas) + "</td></tr>";
          });
          htmlAssuntos += "</tbody></table>";
        });
        document.getElementById("estatisticas-assuntos").innerHTML = htmlAssuntos;
        var btn = document.getElementById("baixar-relatorio");
        var aviso = document.getElementById("estatisticas-aviso");
        btn.disabled = g.conferidas === 0;
        aviso.textContent = g.conferidas === 0
          ? "Nenhuma questão conferida ainda."
          : "O relatório completo traz as " + g.erros + (g.erros === 1 ? " questão errada" : " questões erradas") +
            " e as " + g.acertos + (g.acertos === 1 ? " acertada" : " acertadas") +
            ", com enunciado, sua marcação, gabarito e comentário — para mandar ao Muse depois e avaliar também acerto por questão fácil ou chute.";
      }

      function textoEstatisticasAssuntos() {
        var stats = calcularEstatisticas();
        var linhas = ["Estatísticas por assunto — Questões inéditas Perfil 1 (feitas = conferidas)"];
        Object.keys(BLOCOS).forEach(function (n) {
          var itensBloco = ITENS.filter(function (i) {
            return String(i.bloco) === n && stats.porItem[i.num] && stats.porItem[i.num].total > 0;
          });
          if (!itensBloco.length) return;
          linhas.push("");
          linhas.push(BLOCOS[n][0] + ":");
          itensBloco.forEach(function (i) {
            var a = stats.porItem[i.num];
            linhas.push("- " + i.titulo + ": feitas " + a.conferidas + "/" + a.total +
              ", acertos " + a.acertos + ", erros " + a.erros + ", " + pct(a.acertos, a.conferidas) + " de acerto.");
          });
        });
        return linhas.join("\n") + "\n";
      }

      async function copiarEstatisticasAssuntos() {
        var aviso = document.getElementById("copiar-assuntos-aviso");
        try {
          await navigator.clipboard.writeText(textoEstatisticasAssuntos());
          aviso.textContent = "Estatísticas por assunto copiadas.";
        } catch (e) {
          aviso.textContent = "Não consegui copiar automaticamente neste navegador.";
        }
      }

      function gerarRelatorioCompleto() {
        var stats = calcularEstatisticas();
        var g = stats.geral;
        var hoje = new Date();
        var dataBR = hoje.toLocaleDateString("pt-BR");
        var linhas = [];
        linhas.push("Relatório completo — Questões inéditas Perfil 1 (BACEN, Supervisão do SFN)");
        linhas.push("Gerado em " + dataBR);
        linhas.push("");
        linhas.push("Resumo geral: " + g.conferidas + " de " + g.total + " conferidas, " +
          g.acertos + (g.acertos === 1 ? " acerto, " : " acertos, ") + g.erros + (g.erros === 1 ? " erro, " : " erros, ") + (g.total - g.conferidas) +
          " restantes; aproveitamento nas conferidas: " + pct(g.acertos, g.conferidas) + ".");
        var pc = stats.porClassificacao;
        linhas.push("Classificação das acertadas: " + CLASSIFICACOES.map(function (c) {
          return c.rotulo + " " + pc[c.id];
        }).join(", ") + ", sem classificar " + pc.semClassificacao + ".");
        linhas.push("");
        linhas.push("Por bloco:");
        Object.keys(BLOCOS).forEach(function (n) {
          var b = stats.porBloco[n];
          linhas.push("- " + nomeBloco(n) + ": " + b.conferidas + "/" + b.total + " conferidas, " +
            b.acertos + (b.acertos === 1 ? " acerto, " : " acertos, ") + b.erros + (b.erros === 1 ? " erro, " : " erros, ") + pct(b.acertos, b.conferidas) + " de acerto.");
        });
        linhas.push("");
        linhas.push(textoEstatisticasAssuntos().trimEnd());
        linhas.push("");
        function acrescentarQuestao(q) {
          var st = estadoQuestao(q);
          linhas.push("");
          linhas.push("------------------------------------------------------------");
          linhas.push("Questão " + q.codigo + " — item " + q.item + ": " + tituloItem(q.item));
          if (st.ok) linhas.push("Classificação do acerto: " + (rotuloClassificacao(st.cls) || "sem classificar"));
          if (st.obs && st.obs.trim()) linhas.push("Minha observação: " + st.obs.trim());
          linhas.push("");
          linhas.push("Enunciado:");
          linhas.push(textoPuro(q.enunciado));
          linhas.push("");
          linhas.push("Você marcou: " + LETRAS[st.s] + ") " + textoPuro(q.alternativas[st.s]));
          linhas.push("Gabarito: " + LETRAS[q.gabarito] + ") " + textoPuro(q.alternativas[q.gabarito]));
          linhas.push("");
          linhas.push("Gabarito comentado:");
          linhas.push(textoPuro(q.comentario));
        }
        linhas.push("Questões erradas (" + g.erros + "):");
        QUESTOES.forEach(function (q) {
          var st = estadoQuestao(q);
          if (!st.c || st.ok) return;
          acrescentarQuestao(q);
        });
        linhas.push("");
        linhas.push("Questões acertadas (" + g.acertos + "):");
        QUESTOES.forEach(function (q) {
          var st = estadoQuestao(q);
          if (!st.c || !st.ok) return;
          acrescentarQuestao(q);
        });
        linhas.push("");
        linhas.push("------------------------------------------------------------");
        linhas.push("Muse, analise minhas questões erradas e acertadas acima: aponte os temas em que estou mais fraco,");
        linhas.push("explique os assuntos que eu não dominei, avalie nas acertadas se o acerto indica domínio ou pode ter sido");
        linhas.push("questão fácil, eliminação ou chute (falso positivo), usando a classificação que marquei em cada acertada");
        linhas.push("(Sabia/domino, Dúvida pontual, Muita dúvida, Chute ou Fácil demais) e as observações que escrevi em cada questão,");
        linhas.push("e sugira o que reforçar no material.");
        return linhas.join("\n") + "\n";
      }

      function baixarRelatorio() {
        var conteudo = gerarRelatorioCompleto();
        var hoje = new Date();
        var iso = hoje.getFullYear() + "-" +
          String(hoje.getMonth() + 1).padStart(2, "0") + "-" +
          String(hoje.getDate()).padStart(2, "0");
        var blob = new Blob([conteudo], { type: "text/plain;charset=utf-8" });
        var url = URL.createObjectURL(blob);
        var a = document.createElement("a");
        a.href = url;
        a.download = "relatorio-completo-ineditas-perfil1-" + iso + ".txt";
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
      }

      function aplicarTema(tema, salvar) {
        document.documentElement.dataset.tema = tema;
        var btn = document.getElementById("alternar-tema");
        if (btn) {
          btn.textContent = tema === "escuro" ? "Modo claro" : "Modo escuro";
          btn.setAttribute("aria-pressed", tema === "escuro" ? "true" : "false");
          btn.setAttribute("aria-label", tema === "escuro" ? "Mudar para modo claro" : "Mudar para modo escuro");
        }
        if (salvar) {
          try { localStorage.setItem("ineditas-perfil4-tema", tema); } catch (e) {}
        }
      }

      function montarTemaEstatisticas() {
        aplicarTema(document.documentElement.dataset.tema === "escuro" ? "escuro" : "claro", false);
        document.getElementById("alternar-tema").addEventListener("click", function () {
          aplicarTema(document.documentElement.dataset.tema === "escuro" ? "claro" : "escuro", true);
        });
        document.getElementById("baixar-relatorio").addEventListener("click", baixarRelatorio);
        document.getElementById("copiar-assuntos").addEventListener("click", copiarEstatisticasAssuntos);
      }

function atualizarPlacar() {
  let conferidas = 0;
  let acertos = 0;
  QUESTOES.forEach((q) => {
    const st = estadoQuestao(q);
    if (st.c) {
      conferidas++;
      if (st.ok) acertos++;
    }
  });
  const total = QUESTOES.length;
  document.getElementById("placar").innerHTML =
    `${conferidas} de ${total} conferidas <span>· ${acertos} ${acertos === 1 ? "acerto" : "acertos"}</span>`;
  document.getElementById("trilho-preenchimento").style.width = `${(conferidas / total) * 100}%`;
  atualizarEstatisticas();
  const fim = document.getElementById("fechamento");
  fim.className = conferidas === total ? "fechamento visivel" : "fechamento";
  fim.innerHTML = conferidas === total
    ? `<p class="nota">${acertos} de ${total}</p><p>As ${total} foram conferidas. Volte aos itens em que errou e tente de novo depois.</p>`
    : "";
}

async function iniciar() {
  if (!configurado()) {
    authStatus.textContent = "Falta configurar o Firebase em config.js. Veja o README.";
    loginBtn.disabled = true;
    return;
  }
  const app = initializeApp(firebaseConfig);
  auth = getAuth(app);
  db = getFirestore(app);
  await setPersistence(auth, browserLocalPersistence); // login automático nas próximas visitas

  loginBtn.addEventListener("click", async () => {
    authErro.textContent = "";
    loginBtn.disabled = true;
    try {
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: "select_account" });
      await signInWithPopup(auth, provider);
    } catch (e) {
      console.error(e);
      authErro.textContent = "Não consegui entrar. Confira se o domínio do GitHub Pages foi autorizado no Firebase.";
    } finally {
      loginBtn.disabled = false;
    }
  });

  document.getElementById("logout").addEventListener("click", async () => {
    await salvarAgora();
    await signOut(auth);
  });

  onAuthStateChanged(auth, async (user) => {
    if (!user) {
      usuario = null;
      gate.hidden = false;
      appEl.hidden = true;
      authStatus.textContent = "Entre uma vez; depois o login fica automático neste navegador.";
      return;
    }
    const email = (user.email || "").toLowerCase();
    if (email !== ALLOWED_EMAIL.toLowerCase()) {
      authErro.textContent = `A conta ${user.email} não está autorizada.`;
      await signOut(auth);
      return;
    }
    usuario = user;
    document.getElementById("usuario-email").textContent = user.email;
    await carregarProgresso();
    gate.hidden = true;
    appEl.hidden = false;
    montar();
  });
}

iniciar().catch((e) => {
  console.error(e);
  authStatus.textContent = "Erro ao iniciar. Confira config.js e o README.";
});
