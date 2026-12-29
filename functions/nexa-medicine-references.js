"use strict";

const referenceCatalog = require("./data/nexa-pharmacy-medicine-reference-catalog.json");
const routeCatalog = require("./data/nexa-pharmacy-medicine-route-catalog.json");

const DEFAULT_MEDICINE_REFERENCES = Object.freeze({
  version: "nexa-pharmacy-v1",
  pharmaceuticalForms: referenceCatalog.forms,
  administrationRoutes: routeCatalog.categories.flatMap((entry) => entry.subcategories),
  therapeuticClasses: referenceCatalog.classes,
});

function cleanReference(value) {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 160) : "";
}

function normalizeReferenceList(value, fallback, maximum) {
  const source = Array.isArray(value) && value.length ? value : fallback;
  const seen = new Set();
  return source.map(cleanReference).filter((item) => {
    const key = item.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase("fr");
    if (!item || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, maximum);
}

function normalizeMedicineReferences(raw = {}) {
  return {
    version: cleanReference(raw.version).slice(0, 40) || DEFAULT_MEDICINE_REFERENCES.version,
    pharmaceuticalForms: normalizeReferenceList(raw.pharmaceuticalForms, DEFAULT_MEDICINE_REFERENCES.pharmaceuticalForms, 300),
    administrationRoutes: normalizeReferenceList(raw.administrationRoutes, DEFAULT_MEDICINE_REFERENCES.administrationRoutes, 160),
    therapeuticClasses: normalizeReferenceList(raw.therapeuticClasses, DEFAULT_MEDICINE_REFERENCES.therapeuticClasses, 400),
  };
}

async function loadMedicineReferences(db) {
  const snapshot = await db.collection("nexaMedicineReferenceSets").doc("active").get();
  return normalizeMedicineReferences(snapshot.exists ? snapshot.data() : {});
}

function isAllowedMedicineReference(field, value, references) {
  return references[field].includes(value);
}

module.exports = { DEFAULT_MEDICINE_REFERENCES, cleanReference, normalizeMedicineReferences, loadMedicineReferences, isAllowedMedicineReference };
