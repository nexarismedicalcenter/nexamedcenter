import { FUNCTIONS_BASE_URL } from "./firebase-config.js";
import { fetchNexaPublicFunction } from "./firebase-client.js";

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
  return card;
}

async function loadDoctors() {
  if (!doctorsRoot) return;
  try {
    const payload = await readPublicList("publicCatalog", { type: "doctors" });
    const doctors = Array.isArray(payload.results) ? payload.results.slice(0, 3) : [];
    if (!doctors.length) {
      setEmptyState(doctorsRoot, "Aucun profil médical publié pour le moment.");
      return;
    }
    doctorsRoot.replaceChildren(...doctors.map(renderDoctor));
    doctorsRoot.setAttribute("aria-busy", "false");
  } catch {
    setEmptyState(doctorsRoot, "Répertoire momentanément indisponible.");
  }
}

void loadDoctors();
