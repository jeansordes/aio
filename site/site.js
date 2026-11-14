document.querySelectorAll("[data-copy]").forEach((button) => {
  button.addEventListener("click", async () => {
    const text = button.dataset.copy;
    const originalLabel = button.textContent;
    const status = document.getElementById("copy-status");
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = document.documentElement.lang === "fr" ? "Copié !" : "Copied!";
      button.setAttribute("aria-label", document.documentElement.lang === "fr" ? "Commande copiée" : "Command copied");
      if (status) status.textContent = document.documentElement.lang === "fr" ? "Commande copiée dans le presse-papiers." : "Command copied to clipboard.";
    } catch {
      button.textContent = document.documentElement.lang === "fr" ? "Sélectionner" : "Select";
      const range = document.createRange();
      const code = button.parentElement.querySelector("code") || button.closest(".install-inline").querySelector("code");
      if (code) {
        range.selectNodeContents(code);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      }
      if (status) status.textContent = document.documentElement.lang === "fr" ? "La commande est sélectionnée. Copiez-la depuis le menu Édition." : "The command is selected. Copy it from the Edit menu.";
    }
    window.setTimeout(() => {
      button.textContent = originalLabel;
      button.setAttribute("aria-label", document.documentElement.lang === "fr" ? "Copier la commande" : "Copy command");
    }, 1800);
  });
});
