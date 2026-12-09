(() => {
  const forms = [...document.querySelectorAll("[data-nexa-search-form]")];
  const homeForm = document.querySelector("#nexa-home-search");
  if (homeForm && !forms.includes(homeForm)) forms.push(homeForm);
  if (!forms.length) return;

  const routes = [
    { type: "pharmacies", terms: /\b(pharmacie|pharmacien|medicament|medicaments|ordonnance|vitamine|paracetamol|doliprane|comprime|sirop)\b/ },
    { type: "laboratories", terms: /\b(laboratoire|laboratoires|analyse|analyses|prise de sang|examen de laboratoire)\b/ },
    { type: "imaging-centers", terms: /\b(imagerie|radiologie|radio|echographie|scanner|irm|mammographie)\b/ },
    { type: "nurses", terms: /\b(infirmier|infirmiere|infirmiers|infirmieres|soin infirmier|soins infirmiers|soin a domicile|soins a domicile|pansement|injection)\b/ },
  ];

  const normalize = (value) => value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase("fr");
  const homeVisitTerms = /\b(visite medicale? a domicile|medecin(?:ne)? a domicile|docteur a domicile|consultation a domicile)\b/;

  forms.forEach((form) => {
    const query = form.querySelector('input[name="q"]');
    const type = form.querySelector('input[name="type"]');
    const service = form.querySelector('input[name="service"]');
    if (!query || !type) return;

    form.addEventListener("submit", (event) => {
      const value = query.value.trim();
      if (!value) {
        event.preventDefault();
        query.focus();
        return;
      }

      const normalized = normalize(value);
      const route = routes.find((item) => item.terms.test(normalized));
      type.value = route?.type || "doctors";
      if (service) {
        service.value = !route && homeVisitTerms.test(normalized) ? "HOME_VISIT" : "";
        service.disabled = !service.value;
      }
      query.value = value;
    });
  });
})();
