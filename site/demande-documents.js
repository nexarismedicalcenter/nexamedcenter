import { auth, firebaseAuthActions, requestNexaFunction, NexaApiError } from "./firebase-client.js";

const authStatus = document.querySelector("#document-print-auth-status");
const authRequired = document.querySelector("#document-print-auth-required");
const loginLink = document.querySelector("#document-print-login");
const form = document.querySelector("#document-print-form");
const requesterRole = document.querySelector("#document-print-requester-role");
const patientNumber = document.querySelector("#document-print-patient-number");
const documentType = document.querySelector("#document-print-type");
const typePrice = document.querySelector("#document-print-type-price");
const dateRange = document.querySelector("#document-print-date-range");
const startDate = document.querySelector("#document-print-start-date");
const endDate = document.querySelector("#document-print-end-date");
const identityFile = document.querySelector("#document-print-identity");
const authorityWrap = document.querySelector("#document-print-authority-wrap");
const authorityFile = document.querySelector("#document-print-authority");
const formMessage = document.querySelector("#document-print-form-message");
const submitButton = document.querySelector("#document-print-submit");
const requestsSection = document.querySelector("#document-print-requests-section");
const requestsList = document.querySelector("#document-print-requests");
const listMessage = document.querySelector("#document-print-list-message");
const listEmpty = document.querySelector("#document-print-list-empty");
const reloadButton = document.querySelector("#document-print-reload");

let currentUser = null;
let currentSelfPatientNumber = "";
let types = [];
let activeRequestId = "";
let busy = false;

function node(tag, value, className = "") {
  const element = document.createElement(tag);
  if (className) element.className = className;
  element.textContent = value || "";
  return element;
}

function showMessage(element, value, isError = false) {
  element.textContent = value || "";
  element.hidden = !value;
  element.classList.toggle("nexa-auth-message--error", isError);
  element.classList.toggle("nexa-auth-message--notice", Boolean(value) && !isError);
}

function errorText(error) {
  return error instanceof NexaApiError ? error.message : error instanceof Error ? error.message : "La demande NEXA n’a pas abouti. Réessayez.";
}

function updateRequesterFields() {
  const requiresAuthority = ["LEGAL_REPRESENTATIVE", "AUTHORIZED_PERSON"].includes(requesterRole.value);
  authorityWrap.hidden = !requiresAuthority;
  authorityFile.required = requiresAuthority;
  if (!requiresAuthority && currentSelfPatientNumber) patientNumber.value = currentSelfPatientNumber;
}

function selectedType() {
  return types.find((item) => item.id === documentType.value) || null;
}

function updateSelectedType() {
  const selected = selectedType();
  dateRange.hidden = selected?.requiresDateRange !== true;
  startDate.required = selected?.requiresDateRange === true;
  endDate.required = selected?.requiresDateRange === true;
  if (selected?.requiresDateRange !== true) {
    startDate.value = "";
    endDate.value = "";
  }
  typePrice.textContent = selected && Number.isSafeInteger(selected.price)
    ? `Tarif de service actuellement configuré : ${selected.price.toLocaleString("fr-HT")} HTG. Le montant final, frais de paiement inclus, sera confirmé après l’approbation Admin.`
    : "Le tarif sera communiqué après approbation Admin.";
}

function renderTypes(items, selfNumber = "") {
  types = items.filter((item) => item && typeof item.id === "string" && typeof item.label === "string");
  currentSelfPatientNumber = /^NMC-\d{7}$/.test(selfNumber) ? selfNumber : "";
  documentType.replaceChildren(new Option(types.length ? "Choisir un document" : "Aucun document disponible pour le moment", ""));
  for (const item of types) {
    const suffix = Number.isSafeInteger(item.price) ? ` · ${item.price.toLocaleString("fr-HT")} HTG` : "";
    documentType.append(new Option(item.label + suffix, item.id));
  }
  documentType.disabled = types.length === 0;
  submitButton.disabled = types.length === 0 || busy;
  if (requesterRole.value === "PATIENT" && currentSelfPatientNumber) patientNumber.value = currentSelfPatientNumber;
  updateSelectedType();
}

function stateLabel(value) {
  return ({
    PENDING_ADMIN_REVIEW: "En attente de vérification par l’administration",
    REJECTED: "Demande refusée",
    AWAITING_PAYMENT: "Approuvée · paiement à effectuer",
    IN_PRODUCTION: "Paiement confirmé · en préparation",
    READY: "Prête pour la remise",
    DELIVERED: "Remise effectuée",
    REFUND_PENDING: "Remboursement Wallet en cours d’examen",
    REFUNDED: "Remboursée au Wallet NEXA",
  })[value] || value || "État indisponible";
}

function formatDate(value) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : new Intl.DateTimeFormat("fr-HT", { dateStyle: "medium", timeStyle: "short" }).format(date);
}

function validStorageUrl(value) {
  try {
    const url = new URL(String(value || ""));
    return url.protocol === "https:" && (url.hostname === "storage.googleapis.com" || url.hostname.endsWith(".storage.googleapis.com")) ? url : null;
  } catch { return null; }
}

async function uploadEvidence(user, requestId, fileKind, file) {
  if (!(file instanceof File) || !["application/pdf", "image/jpeg", "image/png"].includes(file.type) || file.size < 1 || file.size > 15 * 1024 * 1024) {
    throw new Error("Choisissez un PDF, JPEG ou PNG de 15 Mo maximum.");
  }
  const started = await requestNexaFunction(user, "nexaDocumentPrintCreateUpload", "POST", {
    requestId, fileKind, contentType: file.type, fileName: file.name, size: file.size,
  });
  const url = validStorageUrl(started.uploadUrl);
  if (!url || !started.fields || typeof started.fields !== "object") throw new Error("La destination sécurisée du fichier n’est pas valide.");
  const data = new FormData();
  for (const [key, value] of Object.entries(started.fields)) {
    if (typeof value !== "string") throw new Error("La session de téléversement n’est pas valide.");
    data.append(key, value);
  }
  data.append("file", file);
  let response;
  try {
    response = await fetch(url.href, { method: "POST", body: data, cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer" });
  } catch { throw new Error("Le téléversement sécurisé n’a pas abouti. Réessayez."); }
  if (!response.ok) throw new Error("Le téléversement sécurisé n’a pas abouti. Réessayez.");
  return started.uploadId;
}

async function requestSecurePdf(requestId, button) {
  if (!currentUser) return;
  button.disabled = true;
  try {
    const result = await requestNexaFunction(currentUser, "nexaPatientDocumentPrintPdf", "GET", undefined, { requestId });
    const url = validStorageUrl(result.downloadUrl);
    if (!url) throw new Error("Le lien de téléchargement n’est pas valide.");
    window.location.assign(url.href);
  } catch (error) {
    showMessage(listMessage, errorText(error), true);
  } finally { button.disabled = false; }
}

async function payWithWallet(request, button) {
  if (!currentUser || !request.orderId) return;
  button.disabled = true;
  button.textContent = "Paiement en cours…";
  try {
    const result = await requestNexaFunction(currentUser, "nexaDocumentPrintWalletPay", "POST", { orderId: request.orderId });
    if (result.status !== "paid") throw new Error("Le paiement Wallet n’a pas été confirmé.");
    showMessage(listMessage, "Paiement confirmé. La préparation commence et le délai cible est de 24 à 48 heures.");
    await loadRequests();
  } catch (error) {
    showMessage(listMessage, errorText(error), true);
    button.disabled = false;
    button.textContent = "Payer avec Wallet NEXA";
  }
}

async function payWithMoncash(request, button) {
  if (!currentUser || !request.paymentRef) return;
  button.disabled = true;
  button.textContent = "Préparation de MonCash…";
  try {
    const result = await requestNexaFunction(currentUser, "nexaDocumentPrintMoncashCreate", "POST", { paymentRef: request.paymentRef });
    if (result.status === "paid") {
      await loadRequests();
      return;
    }
    const checkout = new URL(String(result.checkoutUrl || ""));
    if (result.status !== "pending" || checkout.protocol !== "https:" || checkout.hostname !== "moncashbutton.digicelgroup.com") {
      throw new Error("Le lien MonCash n’a pas pu être validé.");
    }
    window.location.assign(checkout.href);
  } catch (error) {
    showMessage(listMessage, errorText(error), true);
    button.disabled = false;
    button.textContent = "Payer avec MonCash";
  }
}

function renderRequest(request) {
  const item = document.createElement("li");
  item.className = "document-print-request-item";
  item.append(node("strong", request.documentTypeLabel || "Document"), node("span", stateLabel(request.status), "document-print-status"));
  const details = [];
  if (request.requestId) details.push("Référence : " + request.requestId);
  if (request.requestedAt) details.push("Demande reçue : " + formatDate(request.requestedAt));
  if (request.startDate || request.endDate) details.push(`Période : ${request.startDate || "…"} au ${request.endDate || "…"}`);
  if (Number.isSafeInteger(request.amount)) details.push("Service : " + request.amount.toLocaleString("fr-HT") + " HTG");
  if (Number.isSafeInteger(request.transactionFee) && request.transactionFee > 0) details.push("Frais : " + request.transactionFee.toLocaleString("fr-HT") + " HTG");
  if (Number.isSafeInteger(request.totalAmount)) details.push("Total : " + request.totalAmount.toLocaleString("fr-HT") + " HTG");
  if (request.readyBy) details.push("Délai cible : avant le " + formatDate(request.readyBy));
  if (request.deliveryInstructions) details.push("Remise : " + request.deliveryInstructions);
  for (const line of details) item.append(node("p", line, "document-print-hint"));
  if (request.rejectionReason) item.append(node("p", "Motif : " + request.rejectionReason, "document-print-hint"));
  if (request.status === "AWAITING_PAYMENT" && request.canPay && request.orderId && request.paymentRef) {
    const actions = document.createElement("div");
    actions.className = "document-print-actions";
    const wallet = document.createElement("button");
    wallet.type = "button";
    wallet.className = "nexa-auth-button";
    wallet.textContent = "Payer avec Wallet NEXA";
    wallet.addEventListener("click", () => void payWithWallet(request, wallet));
    const moncash = document.createElement("button");
    moncash.type = "button";
    moncash.className = "nexa-auth-button nexa-auth-button--google";
    moncash.textContent = "Payer avec MonCash";
    moncash.addEventListener("click", () => void payWithMoncash(request, moncash));
    actions.append(wallet, moncash);
    item.append(actions);
  }
  if (request.securePdfAvailable) {
    const download = document.createElement("button");
    download.type = "button";
    download.className = "nexa-auth-button nexa-auth-button--google";
    download.textContent = "Télécharger le PDF sécurisé";
    download.addEventListener("click", () => void requestSecurePdf(request.requestId, download));
    item.append(download);
  }
  return item;
}

async function loadRequests() {
  const user = currentUser;
  if (!user) return;
  requestsSection.hidden = false;
  reloadButton.disabled = true;
  showMessage(listMessage, "Chargement des demandes…");
  try {
    const result = await requestNexaFunction(user, "nexaPatientDocumentPrintRequests");
    if (currentUser !== user) return;
    renderTypes(Array.isArray(result.documentTypes) ? result.documentTypes : [], result.selfPatientNumber || "");
    const requests = Array.isArray(result.requests) ? result.requests : [];
    requestsList.replaceChildren(...requests.map(renderRequest));
    listEmpty.hidden = requests.length !== 0;
    showMessage(listMessage, "");
    if (window.location.hash === "#documents") requestAnimationFrame(() => requestsSection.scrollIntoView({ block: "start" }));
  } catch (error) {
    if (currentUser === user) showMessage(listMessage, errorText(error), true);
  } finally {
    if (currentUser === user) reloadButton.disabled = false;
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!currentUser || busy) return;
  const selected = selectedType();
  if (!selected) {
    showMessage(formMessage, "Choisissez un type de document disponible.", true);
    return;
  }
  const identity = identityFile.files?.[0];
  const authority = authorityFile.files?.[0];
  const requiresAuthority = ["LEGAL_REPRESENTATIVE", "AUTHORIZED_PERSON"].includes(requesterRole.value);
  if (!identity || (requiresAuthority && !authority)) {
    showMessage(formMessage, requiresAuthority
      ? "Ajoutez votre pièce d’identité et le justificatif de représentation ou de mandat."
      : "Ajoutez votre pièce d’identité.", true);
    return;
  }
  const user = currentUser;
  busy = true;
  submitButton.disabled = true;
  submitButton.textContent = "Envoi sécurisé…";
  showMessage(formMessage, "Téléversement et vérification des justificatifs…");
  try {
    if (!activeRequestId) activeRequestId = crypto.randomUUID();
    const identityUploadId = await uploadEvidence(user, activeRequestId, "IDENTITY", identity);
    const authorityUploadId = requiresAuthority ? await uploadEvidence(user, activeRequestId, "AUTHORIZATION", authority) : "";
    const result = await requestNexaFunction(user, "nexaPatientDocumentPrintSubmit", "POST", {
      requestId: activeRequestId,
      requesterRole: requesterRole.value,
      patientNumber: patientNumber.value.trim().toUpperCase(),
      documentTypeId: selected.id,
      deliveryPreference: document.querySelector("#document-print-delivery").value,
      startDate: startDate.value,
      endDate: endDate.value,
      identityUploadId,
      authorityUploadId,
    });
    if (currentUser !== user) return;
    activeRequestId = "";
    form.reset();
    patientNumber.value = currentSelfPatientNumber;
    updateRequesterFields();
    updateSelectedType();
    showMessage(formMessage, "Votre demande a été envoyée. L’administration NEXARIS l’examinera avant de confirmer le tarif.");
    await loadRequests();
  } catch (error) {
    if (currentUser === user) showMessage(formMessage, errorText(error), true);
  } finally {
    if (currentUser === user) {
      busy = false;
      submitButton.textContent = "Envoyer la demande";
      submitButton.disabled = types.length === 0;
    }
  }
});

requesterRole.addEventListener("change", updateRequesterFields);
documentType.addEventListener("change", updateSelectedType);
reloadButton.addEventListener("click", () => { void loadRequests(); });

firebaseAuthActions.onAuthStateChanged(auth, (user) => {
  currentUser = user;
  if (!user) {
    authStatus.hidden = true;
    authRequired.hidden = false;
    form.hidden = true;
    requestsSection.hidden = true;
    loginLink.href = "./connexion.html?next=" + encodeURIComponent("./demande-documents.html#documents");
    return;
  }
  authStatus.hidden = true;
  authRequired.hidden = true;
  form.hidden = false;
  requestsSection.hidden = false;
  void loadRequests();
});

const year = document.querySelector("#current-year");
if (year) year.textContent = String(new Date().getFullYear());
