(() => {
  const form = document.querySelector("#nexa-home-search");
  const query = document.querySelector("#nexa-home-search-query");
  const type = document.querySelector("#nexa-home-search-type");
  if (!form || !query || !type) return;

  const routes = [
    { type: "pharmacies", terms: /\b(pharmacie|pharmacien|medicament|medicaments|ordonnance|vitamine|paracetamol|doliprane|comprime|sirop)\b/ },
    { type: "laboratories", terms: /\b(laboratoire|laboratoires|analyse|analyses|prise de sang|examen de laboratoire)\b/ },
    { type: "imaging-centers", terms: /\b(imagerie|radiologie|radio|echographie|scanner|irm|mammographie)\b/ },
    { type: "nurses", terms: /\b(infirmier|infirmiere|infirmiers|infirmieres|soin infirmier|pansement|injection)\b/ },
  ];

  form.addEventListener("submit", (event) => {
    const value = query.value.trim();
    if (!value) {
      event.preventDefault();
      query.focus();
      return;
    }

    const normalized = value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase("fr");
    type.value = routes.find((route) => route.terms.test(normalized))?.type || "doctors";
    query.value = value;
  });
})();
