"use strict";

const { createHash } = require("node:crypto");

function normalizedDeliveryLocation(value) {
  return typeof value === "string"
    ? value.replace(/[\u0000-\u001f\u007f]/g, " ").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .replace(/\s+/g, " ").trim().toLocaleLowerCase("fr")
    : "";
}

function deliveryZoneDocumentId(department, commune) {
  const normalizedDepartment = normalizedDeliveryLocation(department);
  const normalizedCommune = normalizedDeliveryLocation(commune);
  if (!normalizedDepartment || !normalizedCommune) return "";
  return createHash("sha256").update(`${normalizedDepartment}|${normalizedCommune}`).digest("hex");
}

function calculateManagedDeliveryFee(zone, totalUnits) {
  if (!zone || !Number.isSafeInteger(totalUnits) || totalUnits < 1) return null;
  const baseFee = zone.deliveryFee;
  const additionalUnitFee = zone.additionalUnitFee;
  if (!Number.isSafeInteger(baseFee) || baseFee < 0 || !Number.isSafeInteger(additionalUnitFee) || additionalUnitFee < 0) return null;
  const additionalUnits = Math.max(0, totalUnits - 1);
  const deliveryFee = baseFee + additionalUnitFee * additionalUnits;
  return Number.isSafeInteger(deliveryFee) ? { deliveryFee, additionalUnits } : null;
}

module.exports = { normalizedDeliveryLocation, deliveryZoneDocumentId, calculateManagedDeliveryFee };
