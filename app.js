// Comptoir Magic : évaluer une carte, enregistrer une commande, suivre le stock.
const DEPOT = 'lucsavi3182/mtg-tracker-bot';
const API = `https://api.github.com/repos/${DEPOT}`;
const BRANCHE_RAPPORTS = 'reports';
const BUDGET = 200;

// Mêmes frais que mtgbot/economie.py : à changer aux deux endroits
const COMMISSION = 0.05;
const FRAIS_VENTE = 0.25;
const MARGE_MIN = 0.10;
const PORT_GROUPE = 0.40;

const $ = (id) => document.getElementById(id);
const euro = (v) => new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR' }).format(v);
const signe = (v) => new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR', signDisplay: 'exceptZero' }).format(v);
const pourcent = (v) => new Intl.NumberFormat('fr-FR', { style: 'percent', maximumFractionDigits: 0, signDisplay: 'exceptZero' }).format(v);
const nombre = (v) => {
  const n = parseFloat(String(v ?? '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
};
const attendre = (ms) => new Promise((r) => setTimeout(r, ms));

/** Crée un élément. Les textes passent par textContent : un nom de carte n'est jamais interprété comme du code. */
function el(balise, props = {}, ...enfants) {
  const e = document.createElement(balise);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k.startsWith('--')) e.style.setProperty(k, v);
    else if (v !== false && v != null) e.setAttribute(k, v === true ? '' : v);
  }
  e.append(...enfants.flat().filter((x) => x != null && x !== false));
  return e;
}

let minuteur;
function annoncer(texte, ton = 'info', duree = 5000) {
  const m = $('message');
  clearTimeout(minuteur);
  m.textContent = texte;
  m.dataset.ton = ton;
  m.showPopover?.();
  if (duree) minuteur = setTimeout(() => m.hidePopover?.(), duree);
}

// --- Navigation -------------------------------------------------------------------------------------------------

const TITRES = { evaluer: 'Évaluer une carte', commande: 'Commande', stock: 'Stock' };
function aller(vue) {
  const changer = () => {
    for (const v of Object.keys(TITRES)) $(`vue-${v}`).hidden = v !== vue;
    for (const b of document.querySelectorAll('nav button')) b.toggleAttribute('aria-current', b.dataset.vue === vue);
    document.querySelector('nav [aria-current]').setAttribute('aria-current', 'page');
    $('titre').textContent = TITRES[vue];
    scrollTo(0, 0);
  };
  if (document.startViewTransition) document.startViewTransition(changer);
  else changer();
  if (vue === 'stock') chargerStock();
}
for (const b of document.querySelectorAll('nav button')) b.addEventListener('click', () => aller(b.dataset.vue));

// --- Connexion et lecture des rapports --------------------------------------------------------------------------

const lireJeton = () => {
  try { return localStorage.getItem('mtg_gh_token') || ''; } catch { return ''; }
};
const entetes = () => ({ Authorization: `Bearer ${lireJeton()}`, Accept: 'application/vnd.github+json' });

function etatConnexion(etat, texte) {
  $('ouvrirConnexion').dataset.etat = etat;
  $('etatConnexion').textContent = texte;
}
function ouvrirConnexion() {
  $('jeton').value = lireJeton();
  $('connexion').returnValue = '';
  $('connexion').showModal();
}
$('ouvrirConnexion').addEventListener('click', ouvrirConnexion);
$('connexion').addEventListener('close', () => {
  if ($('connexion').returnValue !== 'oui') return;
  try { localStorage.setItem('mtg_gh_token', $('jeton').value.trim()); } catch { annoncer('Ce navigateur refuse de garder le jeton.', 'erreur'); }
  chargerRapports();
  chargerStock();
});

class ErreurGitHub extends Error {
  constructor(statut) {
    super({ 401: 'Jeton GitHub refusé ou expiré. Change-le dans Connexion.', 403: 'Ce jeton n’a pas les droits nécessaires sur mtg-tracker-bot.', 404: 'Rapport introuvable, ou jeton sans accès au dépôt.' }[statut] || `GitHub a répondu avec l’erreur ${statut}.`);
    this.statut = statut;
  }
}

/** Lit un CSV (séparateur « ; », guillemets possibles) et renvoie des objets indexés par nom de colonne. */
function lireCsv(texte) {
  const decouper = (ligne) => {
    if (!ligne.includes('"')) return ligne.split(';');
    const champs = [];
    let champ = '', dedans = false;
    for (let i = 0; i < ligne.length; i++) {
      const c = ligne[i];
      if (c === '"' && dedans && ligne[i + 1] === '"') { champ += '"'; i++; }
      else if (c === '"') dedans = !dedans;
      else if (c === ';' && !dedans) { champs.push(champ); champ = ''; }
      else champ += c;
    }
    return [...champs, champ];
  };
  const [tete, ...lignes] = texte.replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  const noms = decouper(tete);
  return lignes.filter(Boolean).map((l) => {
    const v = decouper(l);
    return Object.fromEntries(noms.map((n, i) => [n, v[i] ?? '']));
  });
}
async function rapport(nom) {
  const rep = await fetch(`${API}/contents/${nom}?ref=${BRANCHE_RAPPORTS}`, { headers: { ...entetes(), Accept: 'application/vnd.github.raw+json' }, cache: 'no-store' });
  if (!rep.ok) throw new ErreurGitHub(rep.status);
  return lireCsv(await rep.text());
}

/** cotes : nom en minuscules -> Map(édition -> cotes du bot) */
let cotes = new Map();
let presences = new Map();
let signaux = [];
const cle = (nom) => nom.trim().toLowerCase();

function ranger(nom, edition, c) {
  const k = cle(nom);
  if (!cotes.has(k)) cotes.set(k, new Map());
  if (!cotes.get(k).has(edition)) cotes.get(k).set(edition, c);
}

async function chargerRapports() {
  if (!lireJeton()) {
    etatConnexion('non', 'Connecter');
    return;
  }
  etatConnexion('attente', 'Lecture…');
  try {
    signaux = (await rapport('watchlist_report.csv')).filter((s) => s.Statut === 'ACTIVE' && nombre(s.Prix_Max_Achat));
    cotes = new Map();
    presences = new Map();
    try {
      for (const r of await rapport('cartes_du_jour.csv')) {
        ranger(r.Carte, r.Set, { date: r.Date, bas: nombre(r.Bas), tendance: nombre(r.Tendance), moy7: nombre(r.Moy_7j), moy30: nombre(r.Moy_30j), us: nombre(r.US_USD), usEur: nombre(r.US_EUR), rachat: nombre(r.CK_USD) });
        if (nombre(r.Part_Decks)) presences.set(cle(r.Carte), `${Math.round(100 * nombre(r.Part_Decks))} % des decks en ${r.Format}`);
      }
    } catch (e) {
      if (e.statut !== 404) throw e;
      await chargerAnciensRapports();
    }
    etatConnexion('ok', 'Connecté');
    afficherSignaux();
    if (carte) choisirEdition();
  } catch (e) {
    etatConnexion('non', 'Reconnecter');
    annoncer(e instanceof ErreurGitHub ? e.message : 'Rapports illisibles : vérifie ta connexion internet.', 'erreur', 9000);
  }
}

/** Tant que le bot ne publie pas cartes_du_jour.csv : mêmes données, sans les moyennes de ventes. */
async function chargerAnciensRapports() {
  for (const r of await rapport('prices_history.csv')) {
    const us = nombre(r.US_Market), tendance = nombre(r.EU_Trend), ratio = nombre(r.Ratio_US_EU);
    ranger(r.Carte, r.Set, { date: r.Date, bas: nombre(r.EU_Low), tendance, us, usEur: ratio && tendance ? ratio * tendance : null, rachat: nombre(r.CK_Buylist) });
  }
  const decks = new Map();
  for (const r of await rapport('meta_tournaments.csv')) decks.set(cle(r.Carte), (decks.get(cle(r.Carte)) || 0) + (nombre(r.Nb_Decks) || 0));
  for (const [k, n] of decks) presences.set(k, `${n} decks en 30 jours`);
}

// --- Scryfall ---------------------------------------------------------------------------------------------------

const imageDe = (c, taille = 'normal') => (c?.image_uris ?? c?.card_faces?.[0]?.image_uris)?.[taille];
const vignettes = new Map();

async function impressions(nom) {
  const rep = await fetch(`https://api.scryfall.com/cards/search?q=${encodeURIComponent(`!"${nom}" game:paper`)}&unique=prints&order=released`);
  if (rep.status === 404) return [];
  if (!rep.ok) throw new Error(`Scryfall ${rep.status}`);
  return (await rep.json()).data || [];
}

/** Une seule requête pour toutes les vignettes d'une liste. */
async function chargerVignettes(liste) {
  const ident = (c) => ({ name: c.nom.split(' // ')[0], ...(c.edition && !['UNK', 'LOT'].includes(c.edition) ? { set: c.edition.toLowerCase() } : {}) });
  const k = (c) => `${cle(c.nom)}|${c.edition || ''}`;
  const manque = liste.filter((c) => !vignettes.has(k(c))).slice(0, 75);
  if (manque.length) {
    try {
      const rep = await fetch('https://api.scryfall.com/cards/collection', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ identifiers: manque.map(ident) }) });
      const trouvees = rep.ok ? (await rep.json()).data : [];
      for (const c of manque) {
        const t = trouvees.find((x) => cle(x.name).split(' // ')[0] === cle(c.nom).split(' // ')[0] && (!ident(c).set || x.set === ident(c).set));
        if (t) vignettes.set(k(c), imageDe(t, 'normal'));
      }
    } catch { /* les noms suffisent */ }
  }
  for (const c of liste) {
    const src = vignettes.get(k(c));
    if (src) c.cadre.replaceChildren(el('img', { src, alt: '', loading: 'lazy' }));
  }
}

function brancherRecherche(champ, choisir) {
  const boite = champ.parentElement.querySelector('.propositions');
  let delai, demande = 0;
  champ.addEventListener('input', () => {
    clearTimeout(delai);
    const q = champ.value.trim();
    if (q.length < 3) { boite.hidden = true; return; }
    delai = setTimeout(async () => {
      const n = ++demande;
      try {
        const noms = ((await (await fetch(`https://api.scryfall.com/cards/autocomplete?q=${encodeURIComponent(q)}`)).json()).data || []).slice(0, 8);
        if (n !== demande) return;
        boite.replaceChildren(...noms.map((nom) => el('button', { type: 'button', onclick: () => { boite.hidden = true; champ.value = nom; choisir(nom); } }, nom)));
        boite.hidden = !noms.length;
      } catch { annoncer('Recherche impossible : Scryfall ne répond pas.', 'erreur'); }
    }, 250);
  });
  champ.parentElement.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') boite.hidden = true;
    if (!['ArrowDown', 'ArrowUp'].includes(e.key) || boite.hidden) return;
    e.preventDefault();
    const pile = [champ, ...boite.children];
    pile[(pile.indexOf(document.activeElement) + (e.key === 'ArrowDown' ? 1 : -1) + pile.length) % pile.length].focus();
  });
  champ.parentElement.addEventListener('focusout', (e) => { if (!champ.parentElement.contains(e.relatedTarget)) boite.hidden = true; });
}

// --- Écran « Évaluer » ------------------------------------------------------------------------------------------

let carte = null;      // { nom, versions, signal }
let offres = [{ qte: 4, total: null, port: 1.8 }];

function afficherSignaux() {
  $('vitrine').hidden = !signaux.length;
  const liste = signaux.slice(0, 10).map((s) => ({ nom: s.Carte, edition: s.Set || '', s, cadre: el('span', { class: 'illustration' }, s.Carte) }));
  $('signaux').replaceChildren(...liste.map(({ nom, s, cadre }) => el('li', {}, el('button', { type: 'button', onclick: () => ouvrirCarte(nom, s) }, cadre, el('b', {}, nom), el('span', {}, `sous ${euro(nombre(s.Prix_Max_Achat))}`)))));
  chargerVignettes(liste);
}

async function ouvrirCarte(nom, signal = signaux.find((s) => cle(s.Carte) === cle(nom))) {
  carte = { nom, versions: [], signal };
  offres = [{ qte: 4, total: null, port: 1.8 }];
  $('chercheCarte').value = nom;
  $('analyse').hidden = false;
  $('image').removeAttribute('src');
  $('sansImage').textContent = nom;
  $('sansImage').hidden = false;
  afficherOffres();
  $('edition').replaceChildren(el('option', { value: signal?.Set || 'UNK' }, 'Chargement…'));
  calculer();
  $('analyse').scrollIntoView({ block: 'start', behavior: 'smooth' });
  const demandee = carte;
  try { demandee.versions = await impressions(nom); } catch { annoncer('Scryfall ne répond pas : choisis l’édition plus tard.', 'erreur'); }
  if (carte !== demandee) return;
  const suivies = cotes.get(cle(nom)) ?? new Map();
  const versions = [...demandee.versions].sort((a, b) => suivies.has(b.set.toUpperCase()) - suivies.has(a.set.toUpperCase()));
  $('edition').replaceChildren(...(versions.length
    ? versions.map((v) => el('option', { value: v.set.toUpperCase() }, `${v.set_name} (${v.set.toUpperCase()}, ${v.released_at.slice(0, 4)})`))
    : [...suivies.keys(), 'UNK'].map((s) => el('option', { value: s }, s === 'UNK' ? 'Édition inconnue' : s))));
  const voulue = signal?.Set || [...suivies.keys()][0];
  if (voulue && [...$('edition').options].some((o) => o.value === voulue)) $('edition').value = voulue;
  choisirEdition();
}

/** Remplit les cotes connues du bot pour cette édition ; les autres champs restent à saisir. */
function choisirEdition() {
  const c = cotes.get(cle(carte.nom))?.get($('edition').value);
  for (const champ of document.querySelectorAll('[data-cote]')) champ.value = c?.[champ.dataset.cote]?.toFixed(2) ?? '';
  $('sourceCotes').textContent = c
    ? `Reprises du bot, au ${new Date(`${c.date}T12:00`).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' })}. Corrige-les si Cardmarket affiche autre chose.`
    : 'Le bot ne suit pas cette édition : recopie les chiffres de la fiche Cardmarket.';
  const v = carte.versions.find((x) => x.set.toUpperCase() === $('edition').value);
  const src = imageDe(v);
  if (src) { $('image').src = src; $('image').alt = `${carte.nom}, ${v.set_name}`; }
  else $('image').removeAttribute('src');
  $('sansImage').hidden = Boolean(src);
  calculer();
}
$('edition').addEventListener('change', choisirEdition);
for (const champ of document.querySelectorAll('[data-cote]')) champ.addEventListener('input', calculer);

function afficherOffres() {
  const champ = (o, k, texte, pas, mode) => el('label', {}, texte, el('input', { type: 'number', min: k === 'qte' ? 1 : 0, step: pas, inputmode: mode, value: k === 'qte' ? o[k] : o[k]?.toFixed(2), oninput: (e) => { o[k] = nombre(e.target.value); calculer(); } }));
  $('offres').replaceChildren(...offres.map((o, i) => el('div', { class: 'offre' },
    champ(o, 'qte', 'Quantité', 1, 'numeric'), champ(o, 'total', 'Prix du lot', 0.01, 'decimal'), champ(o, 'port', 'Port', 0.01, 'decimal'),
    el('button', { type: 'button', class: 'retirer', 'aria-label': `Retirer le vendeur ${i + 1}`, onclick: () => { offres.splice(i, 1); afficherOffres(); calculer(); } }))));
}
$('ajouterVendeur').addEventListener('click', () => { offres.push({ qte: 1, total: null, port: 1.8 }); afficherOffres(); calculer(); });

const lireOffre = () => {
  const utiles = offres.filter((o) => o.qte > 0 && o.total > 0);
  const s = (k) => utiles.reduce((t, o) => t + (o[k] || 0), 0);
  return { qte: s('qte'), cartes: s('total'), port: s('port') };
};
const lireCotes = () => Object.fromEntries([...document.querySelectorAll('[data-cote]')].map((c) => [c.dataset.cote, nombre(c.value)]));

/** Coût livré à ne pas dépasser : celui du bot s'il suit la carte, sinon d'après la moyenne de ventes sur 30 jours. */
function plafond(c, qte) {
  const max = nombre(carte.signal?.Prix_Max_Achat);
  if (max && (!carte.signal.Set || carte.signal.Set === $('edition').value)) return { livre: max + PORT_GROUPE, bot: true };
  if (!c.moy30) return null;
  return { livre: (c.moy30 * (1 - COMMISSION) - FRAIS_VENTE / qte) / (1 + MARGE_MIN), bot: false };
}

function calculer() {
  if (!carte) return;
  const c = lireCotes(), o = lireOffre(), qte = o.qte || 4;
  const livre = o.qte ? (o.cartes + o.port) / o.qte : null;
  const max = plafond(c, qte);
  const infos = cotes.get(cle(carte.nom))?.get($('edition').value);
  dessinerRail({ ...c, us: infos?.usEur, max: max?.livre, toi: livre });

  const base = max?.bot ? 'd’après le bot' : 'pour gagner 10 % à la revente';
  let avis = '', phrase, detail;
  if (!max) {
    phrase = 'Il manque la moyenne 30 jours';
    detail = 'Recopie-la depuis Cardmarket : elle sert à calculer ton prix maximal.';
  } else if (livre == null) {
    phrase = `Ne dépasse pas ${euro(max.livre)} livrée`;
    detail = `C’est le coût maximal par carte, port compris, ${base}. Saisis une offre pour la comparer.`;
  } else {
    const ecart = max.livre - livre;
    avis = ecart >= 0 ? 'oui' : 'non';
    phrase = ecart >= 0 ? `${euro(ecart)} sous ton maximum` : `Trop cher de ${euro(-ecart)} par carte`;
    detail = `Elle te revient à ${euro(livre)} livrée, pour un maximum de ${euro(max.livre)} ${base}.`;
    if (ecart >= 0) detail += max.bot ? ' Attention, ce signal est encore en test.' : ' Le bot, lui, ne signale pas cette carte.';
    if (c.moy30) {
      const net = (c.moy30 * (1 - COMMISSION) - FRAIS_VENTE / qte) / livre - 1;
      detail += ` Revendue à ${euro(c.moy30)}, sa moyenne 30 jours, tu ${net >= 0 ? 'gagnerais' : 'perdrais'} ${pourcent(Math.abs(net)).replace('+', '')} après frais.`;
    }
  }
  $('verdict').dataset.avis = avis;
  $('phrase').textContent = phrase;
  $('explication').textContent = detail;

  const reed = carte.versions.length;
  const lignes = [
    ['Avis du bot', carte.signal ? `Repérée le ${new Date(`${carte.signal.Date}T12:00`).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' })}, en test` : 'Aucun signal en cours'],
    ['Prix aux États-Unis', infos?.us ? `${infos.us.toFixed(2).replace('.', ',')} $${infos.usEur ? `, soit ${euro(infos.usEur)}` : ''}` : null],
    ['Racheté par Card Kingdom', infos?.rachat ? `${infos.rachat.toFixed(2).replace('.', ',')} $` : null],
    ['En tournoi', presences.get(cle(carte.nom)) ?? (cotes.size ? 'Pas vue récemment' : null)],
    ['Offre sur Cardmarket', c.dispo ? (c.dispo <= 350 ? 'Rare' : c.dispo <= 1000 ? 'Modérée' : 'Abondante') : null],
    ['Éditions papier', reed ? String(reed) : null],
  ];
  $('reperes').replaceChildren(...lignes.filter(([, v]) => v).map(([k, v]) => el('div', {}, el('dt', {}, k), el('dd', {}, v))));
  $('versCommande').disabled = livre == null;
}

/** La règle des prix : échelle logarithmique verticale, vert jusqu'au prix maximal, or pour ton coût livré. */
function dessinerRail(p) {
  const rail = $('rail');
  const marques = [['bas', 'Plus basse'], ['moy7', '7 jours'], ['moy30', '30 jours'], ['tendance', 'Tendance'], ['us', 'Prix US'], ['max', 'Maximum'], ['toi', 'Ton coût']]
    .filter(([k]) => p[k] > 0).map(([k, nom]) => ({ k, nom, v: p[k] }));
  if (!marques.length) { rail.replaceChildren(); rail.setAttribute('aria-label', 'Aucun prix connu'); return; }
  const logs = marques.map((m) => Math.log(m.v));
  const milieu = (Math.max(...logs) + Math.min(...logs)) / 2;
  const demi = Math.max((Math.max(...logs) - Math.min(...logs)) / 2, 0.18) * 1.18;
  const pos = (v) => 50 - ((Math.log(v) - milieu) / demi) * 50;      // en %, 0 = en haut
  const hauteur = rail.clientHeight || 250;
  const pas = (hauteur < 230 ? 23 : 27) / hauteur * 100;
  marques.sort((a, b) => b.v - a.v);
  marques.forEach((m, i) => { m.vrai = pos(m.v); m.y = Math.max(m.vrai, pas / 2, i ? marques[i - 1].y + pas : 0); });
  for (let i = marques.length - 1; i >= 0; i--) marques[i].y = Math.min(marques[i].y, i === marques.length - 1 ? 100 - pas / 2 : marques[i + 1].y - pas);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const m of marques) {
    const t = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    const y = (x) => (x / 100) * hauteur;
    t.setAttribute('d', `M0 ${y(m.vrai)}H20L31 ${y(m.y)}`);
    svg.append(t);
  }
  const zone = p.max > 0 ? Math.min(100, Math.max(0, 100 - pos(p.max))) : 0;
  rail.replaceChildren(
    el('div', { class: 'piste' }, el('div', { class: 'zone', '--h': `${zone}%` })), svg,
    ...marques.map((m) => el('div', { class: `cote ${m.k === 'max' ? 'maximum' : m.k}`, '--y': `${m.y}%` }, m.nom, el('b', {}, euro(m.v)))));
  rail.setAttribute('aria-label', `Du plus cher au moins cher : ${marques.map((m) => `${m.nom} ${euro(m.v)}`).join(', ')}`);
}
addEventListener('resize', () => carte && calculer());

$('versCommande').addEventListener('click', () => {
  const o = lireOffre();
  if (!o.qte) return;
  const vide = !panier.length || sens() !== 'ACHAT';
  if (sens() !== 'ACHAT') { panier = []; choisirSens('ACHAT'); }
  ajouterAuPanier(carte.nom, $('edition').value || 'UNK', o.qte, o.cartes / o.qte);
  $('port').value = ((vide ? 0 : nombre($('port').value) || 0) + o.port).toFixed(2);
  afficherPanier();
  aller('commande');
  annoncer(`${o.qte} × ${carte.nom} dans la commande.`);
});

// --- Écran « Commande » -----------------------------------------------------------------------------------------

let panier = [];
const sens = () => document.querySelector('[name="sens"]:checked').value;
function choisirSens(v) { document.querySelector(`[name="sens"][value="${v}"]`).checked = true; }

function ajouterAuPanier(nom, edition, qte, prix) {
  const deja = panier.find((l) => cle(l.name) === cle(nom) && l.scode === edition);
  if (deja) {
    deja.price = (deja.qty * deja.price + qte * prix) / (deja.qty + qte);
    deja.qty += qte;
  } else panier.push({ name: nom.trim(), scode: edition.toUpperCase(), qty: qte, price: prix });
}

function afficherPanier() {
  const achat = sens() === 'ACHAT';
  const n = panier.reduce((s, l) => s + l.qty, 0);
  const port = nombre($('port').value) || 0;
  const cartes = panier.reduce((s, l) => s + l.qty * l.price, 0);
  $('titrePanier').textContent = n ? `${n} carte${n > 1 ? 's' : ''} à ${achat ? 'acheter' : 'vendre'}` : 'Aucune carte';
  $('lignes').replaceChildren(...(panier.length ? panier.map((l, i) => el('li', {},
    el('div', {}, el('b', {}, l.name), el('span', {}, `${l.qty} × ${euro(l.price)}${l.scode === 'UNK' ? ', édition inconnue' : `, ${l.scode}`}`)),
    el('strong', {}, euro(l.qty * l.price)),
    el('button', { type: 'button', class: 'retirer', 'aria-label': `Retirer ${l.name}`, onclick: () => { panier.splice(i, 1); afficherPanier(); } })))
    : [el('li', { class: 'note' }, achat ? 'Ajoute une carte, ou pars de l’écran Évaluer.' : 'Ajoute une carte, ou pars de ton stock.')]));
  $('total').textContent = n ? euro(achat ? cartes + port : cartes * (1 - COMMISSION) - port) : '';
  $('total').title = achat ? 'Port compris' : 'Après commission et frais d’envoi';
  $('valider').disabled = !n || envoi;
  $('valider').textContent = envoi ? 'Envoi en cours…' : achat ? 'Enregistrer l’achat' : 'Enregistrer la vente';
  $('pastille').hidden = !n;
  $('pastille').textContent = n;
}
$('port').addEventListener('input', afficherPanier);
for (const r of document.querySelectorAll('[name="sens"]')) r.addEventListener('change', () => { $('port').value = sens() === 'ACHAT' ? '2.40' : '0.25'; afficherPanier(); });

let ajout = '';
async function choisirAjout(nom) {
  ajout = nom;
  $('editionAjout').replaceChildren(el('option', { value: 'UNK' }, 'Chargement…'));
  let versions = [];
  try { versions = await impressions(nom); } catch { annoncer('Éditions introuvables : Scryfall ne répond pas.', 'erreur'); }
  if (ajout !== nom) return;
  $('editionAjout').replaceChildren(...versions.map((v) => el('option', { value: v.set.toUpperCase() }, `${v.set_name} (${v.set.toUpperCase()}, ${v.released_at.slice(0, 4)})`)), el('option', { value: 'UNK' }, 'Édition inconnue'));
}
$('ajouterLigne').addEventListener('click', () => {
  const nom = $('chercheAjout').value.trim(), qte = parseInt($('quantiteAjout').value, 10), prix = nombre($('prixAjout').value);
  if (!nom) return annoncer('Choisis d’abord une carte.', 'erreur');
  if (!(qte > 0) || !(prix > 0)) return annoncer('Indique une quantité et un prix unitaire.', 'erreur');
  ajouterAuPanier(nom, $('editionAjout').value, qte, prix);
  $('chercheAjout').value = $('prixAjout').value = '';
  ajout = '';
  $('editionAjout').replaceChildren(el('option', { value: 'UNK' }, 'Choisis d’abord une carte'));
  afficherPanier();
  annoncer(`${qte} × ${nom} ajoutée${qte > 1 ? 's' : ''}.`);
});

let meilleure = null;
function comparer() {
  const v = (id) => nombre($(id).value), q = Math.max(1, v('cmpQte') || 1), fr = v('cmpPrixFr'), ue = v('cmpPrixUe');
  meilleure = null;
  if (fr && ue) {
    const a = fr + (v('cmpPortFr') || 0) / q, b = ue + (v('cmpPortUe') || 0) / q;
    meilleure = a <= b ? { q, prix: fr, port: v('cmpPortFr') || 0 } : { q, prix: ue, port: v('cmpPortUe') || 0 };
    $('cmpResultat').textContent = `Le vendeur ${a <= b ? 'français' : 'étranger'} revient à ${euro(Math.min(a, b))} la carte livrée, contre ${euro(Math.max(a, b))}. Tu gagnes ${euro(Math.abs(a - b) * q)} sur le lot.`;
  } else $('cmpResultat').textContent = 'Saisis les deux prix pour voir lequel revient le moins cher.';
  $('cmpAppliquer').hidden = !meilleure;
}
for (const id of ['cmpQte', 'cmpPrixFr', 'cmpPortFr', 'cmpPrixUe', 'cmpPortUe']) $(id).addEventListener('input', comparer);
$('cmpAppliquer').addEventListener('click', () => {
  choisirSens('ACHAT');
  $('quantiteAjout').value = meilleure.q;
  $('prixAjout').value = meilleure.prix.toFixed(2);
  $('port').value = meilleure.port.toFixed(2);
  afficherPanier();
  annoncer('Offre reprise. Il reste à choisir la carte.');
});

// --- Envoi au bot -----------------------------------------------------------------------------------------------

async function github(chemin, options = {}) {
  const rep = await fetch(`${API}/${chemin}`, { ...options, headers: { ...entetes(), 'Content-Type': 'application/json' }, cache: 'no-store' });
  if (!rep.ok) throw new ErreurGitHub(rep.status);
  return rep.status === 204 ? null : rep.json();
}
const derniersPassages = async () => (await github('actions/runs?per_page=15')).workflow_runs;

/**
 * Lance une action et attend son vrai résultat. GitHub ne garde qu'une tâche en attente par file :
 * envoyer plusieurs mouvements d'affilée en ferait disparaître, donc on attend que le bot soit libre.
 */
async function lancerAction(inputs, suivre) {
  let passages;
  for (let i = 0; ; i++) {
    passages = await derniersPassages();
    if (!passages.some((p) => p.status !== 'completed' && p.name !== 'Tests')) break;
    if (i >= 90) throw new Error('Le bot est occupé depuis trop longtemps. Réessaie plus tard.');
    suivre('Le bot termine un autre travail, ton envoi attend son tour…');
    await attendre(8000);
  }
  const dernier = Math.max(0, ...passages.map((p) => p.id));
  suivre('Envoi au bot…');
  await github('actions/workflows/trade_manager.yml/dispatches', { method: 'POST', body: JSON.stringify({ ref: 'main', inputs: { set_code: 'UNK', quantity: '0', price_eur: '0', shipping_eur: '0', record_id: '', batch_json: '[]', ...inputs } }) });
  for (let i = 0; i < 75; i++) {
    await attendre(4000);
    const p = (await derniersPassages()).find((x) => x.id > dernier && x.path?.endsWith('trade_manager.yml'));
    if (p?.status === 'completed') {
      if (p.conclusion === 'success') return;
      throw new Error('Le bot a refusé ce mouvement. Le détail est dans la notification.');
    }
    suivre('Enregistrement par le bot…');
  }
  throw new Error('Pas de réponse du bot. Vérifie ton stock avant de recommencer.');
}

let envoi = false;
$('valider').addEventListener('click', async () => {
  if (!lireJeton()) return ouvrirConnexion();
  if (panier.some((l) => !(l.price > 0))) return annoncer('Une carte n’a pas de prix.', 'erreur');
  const achat = sens() === 'ACHAT', port = nombre($('port').value) || 0;
  const suivre = (t) => annoncer(t, 'info', 0);
  envoi = true;
  afficherPanier();
  try {
    if (achat) {
      await lancerAction({ action: 'ACHAT_LOT', card_name: `${panier.length} carte(s)`, set_code: 'LOT', quantity: String(panier.reduce((s, l) => s + l.qty, 0)), shipping_eur: port.toFixed(2), batch_json: JSON.stringify(panier.map((l) => ({ ...l, price: Math.round(l.price * 10000) / 10000 }))) }, suivre);
      panier = [];
    } else {
      const parCarte = port / panier.reduce((s, l) => s + l.qty, 0), nb = panier.length;
      while (panier.length) {
        const l = panier[0], rang = nb > 1 ? ` (${nb - panier.length + 1} sur ${nb})` : '';
        await lancerAction({ action: 'VENTE', card_name: l.name, set_code: l.scode, quantity: String(l.qty), price_eur: l.price.toFixed(2), shipping_eur: (parCarte * l.qty).toFixed(2) }, (t) => suivre(t + rang));
        panier.shift();      // enregistrée : ne sera pas renvoyée si la suivante échoue
        $('port').value = (parCarte * panier.reduce((s, x) => s + x.qty, 0)).toFixed(2);
        afficherPanier();
      }
    }
    $('port').value = achat ? '2.40' : '0.25';
    annoncer(achat ? 'Achat enregistré.' : 'Vente enregistrée.');
    chargerStock();
  } catch (e) {
    annoncer(e.message, 'erreur', 12000);
  } finally {
    envoi = false;
    afficherPanier();
  }
});

// --- Écran « Stock » --------------------------------------------------------------------------------------------

const ETATS = { URGENT_SELL: ['À vendre sans attendre', 'vendre'], TAKE_PROFIT: ['Cible atteinte, à vendre', 'gain'], LET_IT_RUN: ['Cible atteinte, encore de plus en plus jouée', 'gain'] };

async function chargerStock() {
  if (!lireJeton()) {
    $('positions').replaceChildren(el('li', { class: 'vide' }, 'Connecte l’app à GitHub pour voir ton stock. ', el('button', { type: 'button', class: 'lien', onclick: ouvrirConnexion }, 'Se connecter')));
    $('vendues').replaceChildren(el('li', { class: 'vide' }, 'Tes ventes apparaîtront ici.'));
    return;
  }
  let lignes, suivis;
  try { [lignes, suivis] = await Promise.all([rapport('inventory_report.csv'), rapport('watchlist_report.csv')]); } catch (e) {
    annoncer(e instanceof ErreurGitHub ? e.message : 'Stock illisible : vérifie ta connexion internet.', 'erreur', 9000);
    return;
  }
  const stock = lignes.map((r) => {
    const qte = parseInt(r.Qte, 10) || 1, cout = nombre(r.Cout_Total) || 0, vendu = r.Statut === 'SOLD';
    const prix = vendu ? nombre(r.Prix_Vente_U) || 0 : nombre(r.Cours_EU_Actuel) || 0;
    const net = prix * qte * (1 - COMMISSION) - (vendu ? nombre(r.Frais_Vente) ?? FRAIS_VENTE : FRAIS_VENTE) - cout;
    return { id: r.ID, nom: r.Carte, edition: r.Set, qte, cout, vendu, prix, net, cible: nombre(r.Seuil_Vente_U) || 0, achat: r.Date_Achat, vente: r.Date_Vente, statut: r.Statut, cadre: el('span', { class: 'illustration' }, r.Carte) };
  });
  const enCours = stock.filter((p) => !p.vendu), vendues = stock.filter((p) => p.vendu);
  const engage = enCours.reduce((s, p) => s + p.cout, 0), gagne = vendues.reduce((s, p) => s + p.net, 0), dispo = BUDGET + gagne - engage;
  $('disponible').textContent = euro(dispo);
  $('engage').textContent = euro(engage);
  $('gagne').textContent = signe(gagne);
  $('jauge').style.setProperty('--engage', `${Math.min(100, Math.max(0, (100 * engage) / Math.max(1, dispo + engage)))}%`);
  const g = suivis.filter((s) => s.Statut === 'CONFIRMED_SPIKE').length, p = suivis.filter((s) => s.Statut === 'FAILED').length;
  $('bilanSignaux').textContent = g + p ? `Signaux du bot arrivés à échéance : ${g} gagnant${g > 1 ? 's' : ''} sur ${g + p}, frais compris.` : 'Signaux du bot : aucun encore arrivé à échéance (21 jours).';

  const date = (d) => (d ? new Date(`${d}T12:00`).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' }) : '');
  const gain = (x) => el('span', { class: x.net >= 0 ? 'gain' : 'perte' }, `${signe(x.net)} (${pourcent(x.net / (x.cout || 1))})`);
  const titre = (x) => el('h3', {}, `${x.qte} × ${x.nom} `, el('span', { class: 'edition' }, x.edition === 'UNK' ? '' : x.edition));
  $('positions').replaceChildren(...(enCours.length ? enCours.map((x) => {
    const unite = x.cout / x.qte, avance = x.cible > unite ? Math.min(100, Math.max(0, (100 * (x.prix - unite)) / (x.cible - unite))) : 0;
    const [texte, ton] = ETATS[x.statut] ?? [];
    return el('li', {}, x.cadre, titre(x),
      texte ? el('p', { class: 'etat', 'data-etat': ton }, texte) : null,
      el('div', {}, el('p', {}, `Payée ${euro(unite)} livrée le ${date(x.achat)}, cote ${euro(x.prix)}. Revendue aujourd’hui : `, gain(x)),
        el('div', { class: 'chemin', '--p': `${avance}%`, role: 'img', 'aria-label': `${Math.round(avance)} % du chemin vers la cible` }, el('span')),
        el('p', { class: 'note' }, `Cible : ${euro(x.cible)}`)),
      el('div', { class: 'gestes' },
        el('button', { type: 'button', class: 'lien', onclick: () => vendre(x) }, 'Vendre'),
        el('button', { type: 'button', class: 'lien', onclick: () => supprimer(x) }, 'Supprimer')));
  }) : [el('li', { class: 'vide' }, 'Aucune carte en stock. Tes achats enregistrés apparaîtront ici.')]));
  $('vendues').replaceChildren(...(vendues.length ? vendues.map((x) => el('li', {}, x.cadre, titre(x), el('p', {}, `Vendue ${euro(x.prix)} le ${date(x.vente)} : `, gain(x)),
    el('div', { class: 'gestes' }, el('button', { type: 'button', class: 'lien', onclick: () => supprimer(x) }, 'Supprimer')))) : [el('li', { class: 'vide' }, 'Aucune vente pour l’instant.')]));
  chargerVignettes(stock);
}
$('actualiser').addEventListener('click', chargerStock);

function vendre(x) {
  if (sens() !== 'VENTE') { panier = []; choisirSens('VENTE'); $('port').value = '0.25'; }
  if (!panier.some((l) => cle(l.name) === cle(x.nom) && l.scode === x.edition)) ajouterAuPanier(x.nom, x.edition || 'UNK', x.qte, x.prix || x.cible);
  afficherPanier();
  aller('commande');
  annoncer('Vérifie le prix avant d’enregistrer.');
}

function supprimer(x) {
  $('confirmationTitre').textContent = 'Supprimer cette ligne ?';
  $('confirmationTexte').textContent = `${x.qte} × ${x.nom} disparaîtra du stock et des comptes. À utiliser pour corriger une erreur de saisie, pas pour une vente.`;
  const d = $('confirmation');
  d.returnValue = '';
  d.showModal();
  d.onclose = async () => {
    if (d.returnValue !== 'oui') return;
    try {
      await lancerAction({ action: 'SUPPRIMER', card_name: `${x.qte}x ${x.nom}`, record_id: String(x.id) }, (t) => annoncer(t, 'info', 0));
      annoncer('Ligne supprimée.');
      chargerStock();
    } catch (e) { annoncer(e.message, 'erreur', 12000); }
  };
}

// --- Démarrage --------------------------------------------------------------------------------------------------

brancherRecherche($('chercheCarte'), (nom) => ouvrirCarte(nom));
brancherRecherche($('chercheAjout'), choisirAjout);
afficherPanier();
chargerRapports();
if (!lireJeton()) ouvrirConnexion();
