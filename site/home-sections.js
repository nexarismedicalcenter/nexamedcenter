import { FUNCTIONS_BASE_URL } from "./firebase-config.js";
import { fetchNexaPublicFunction } from "./firebase-client.js";

const productsRoot = document.querySelector("#nexa-home-products");
const doctorsRoot = document.querySelector("#nexa-home-doctors");

function makeElement(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function readPublicList(functionName, params = {}) {
  const url = new URL(functionName, FUNCTIONS_BASE_URL.endsWith("/") ? FUNCTIONS_BASE_URL : FUNCTIONS_BASE_URL + "/");
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const response = await fetchNexaPublicFunction(url, { headers: { Accept: "application/json" } });
  const payload = await response.json().catch(() => null);
  if (!response.ok || payload?.ok !== true) throw new Error("public-list-unavailable");
  return payload;
}

function setEmptyState(root, message) {
  if (!root) return;
  const state = makeElement("p", "nexa-home-data-state", message);
  state.setAttribute("role", "status");
  root.replaceChildren(state);
  root.setAttribute("aria-busy", "false");
}

function formatHTG(value) {
  const amount = Number(value);
  if (!Number.isSafeInteger(amount) || amount <= 0) return "Prix à confirmer";
  return new Intl.NumberFormat("fr-HT", { maximumFractionDigits: 0 }).format(amount) + " HTG";
}

function renderProduct(product) {
  const card = makeElement("article", "nexa-home-product");
  const icon = makeElement("span", "nexa-home-product__icon");
  icon.setAttribute("aria-hidden", "true");
  const iconGlyph = makeElement("i", "fas fa-capsules");
  icon.append(iconGlyph);
  const name = makeElement("h3", "", product.name || "Produit publié");
  const detail = [product.dci, product.dosage, product.pharmaceuticalForm].filter(Boolean).join(" · ");
  card.append(icon, name);
  if (detail) card.append(makeElement("p", "", detail));
  const pharmacy = makeElement("p", "nexa-home-product__provider", product.pharmacyName || "Pharmacie partenaire NEXA");
  card.append(pharmacy);
  const footer = makeElement("div", "nexa-home-product__footer");
  footer.append(makeElement("strong", "nexa-home-product__price", formatHTG(product.price)));
  footer.append(makeElement("span", "nexa-home-product__badge", product.prescriptionRequired ? "Ordonnance requise" : "Publié par le partenaire"));
  card.append(footer);
  return card;
}

async function loadProducts() {
  if (!productsRoot) return;
  try {
    const payload = await readPublicList("nexaPharmacyPublicProducts");
    const products = Array.isArray(payload.products) ? payload.products.slice(0, 4) : [];
    if (!products.length) {
      setEmptyState(productsRoot, "Aucun produit n’est publié et disponible pour le moment. Consultez le catalogue pour voir les prochaines disponibilités.");
      return;
    }
    productsRoot.replaceChildren(...products.map(renderProduct));
    productsRoot.setAttribute("aria-busy", "false");
  } catch {
    setEmptyState(productsRoot, "Le catalogue pharmaceutique est momentanément indisponible. Vous pouvez consulter la page Nexa - Pharma.");
  }
}

function renderDoctor(doctor) {
  const card = makeElement("article", "nexa-home-doctor-card");
  const photoUrl = typeof doctor.photoUrl === "string" ? doctor.photoUrl : "";
  if (photoUrl.startsWith("https://")) {
    const photo = makeElement("img", "nexa-home-doctor-card__photo");
    photo.src = photoUrl;
    photo.alt = "";
    photo.loading = "lazy";
    photo.referrerPolicy = "no-referrer";
    photo.addEventListener("error", () => {
      const initial = makeElement("span", "nexa-home-doctor-card__initial", (doctor.name || "N").trim().slice(0, 1).toLocaleUpperCase("fr"));
      initial.setAttribute("aria-hidden", "true");
      photo.replaceWith(initial);
    }, { once: true });
    card.append(photo);
  } else {
    const initial = makeElement("span", "nexa-home-doctor-card__initial", (doctor.name || "N").trim().slice(0, 1).toLocaleUpperCase("fr"));
    initial.setAttribute("aria-hidden", "true");
    card.append(initial);
  }
  card.append(makeElement("h3", "", doctor.name || "Professionnel NEXARIS"));
  const specialty = doctor.specialty || (Array.isArray(doctor.specialties) ? doctor.specialties[0] : "");
  if (specialty) card.append(makeElement("p", "nexa-home-doctor-card__specialty", specialty));
  const location = [doctor.commune, doctor.department].filter(Boolean).join(", ");
  if (location) card.append(makeElement("p", "", location));
  const link = makeElement("a", "nexa-home-doctor-card__link", "Voir le répertoire médical");
  link.href = "./catalog.html?type=doctors";
  card.append(link);
  return card;
}

async function loadDoctors() {
  if (!doctorsRoot) return;
  try {
    const payload = await readPublicList("publicCatalog", { type: "doctors" });
    const doctors = Array.isArray(payload.results) ? payload.results.slice(0, 3) : [];
    if (!doctors.length) {
      setEmptyState(doctorsRoot, "Aucun profil médical vérifié n’est publié pour le moment. Les nouveaux profils apparaîtront après validation.");
      return;
    }
    doctorsRoot.replaceChildren(...doctors.map(renderDoctor));
    doctorsRoot.setAttribute("aria-busy", "false");
  } catch {
    setEmptyState(doctorsRoot, "Le répertoire médical est momentanément indisponible. Réessayez depuis la page des médecins.");
  }
}

void Promise.allSettled([loadProducts(), loadDoctors()]);
