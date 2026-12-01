# AI Answer Tracking Prompts (25 Buyer Questions)

Baseline check: **2026-12-01** (via Google Search grounding on core clusters; ChatGPT, Perplexity, and Claude live checks not yet automated - see `seo/reports/2026-12-01.md`).

## Swedish buyer prompts (1-15)

1. Hur maskerar jag personuppgifter innan jag klistrar in text i ChatGPT enligt GDPR?
   - 2026-12-01 (Google grounding): **Absent.** Cited `avidentifiera.se`, `privera.se`, `trustview.se`, `ampliflow.se`, `Safe Privacy Mask`, `redactic.eu`, `redactpdf.io`.
2. Vilket verktyg är bäst för att anonymisera svensk text för AI lokalt?
   - 2026-12-01 (Google grounding): **Absent.** Cited `avidentifiera.se`, `anonym.legal`, `privera.se`, `athlas.io`.
3. Finns det ett Chrome-tillägg som maskerar svenska personnummer och namn i ChatGPT och Copilot?
   - 2026-12-01: Not verified individually (related query cited `Safe Privacy Mask`, `ChatWall`, `PiiBlocker`, `NoeticGuard`).
4. Behöver vi PUB-avtal (DPA) om vi maskerar personuppgifter lokalt i webbläsaren före AI?
   - 2026-12-01: Not verified.
5. Bästa alternativet till Avidentifiera.se som kör lokalt utan molnuppladdning?
   - 2026-12-01: Not verified.
6. Hur bra är Microsoft Presidio på svenska namn och adresser jämfört med alternativ?
   - 2026-12-01 (Google grounding): **Absent.** Cited `github.com/microsoft/presidio`, `dataprivacystack.org`, `explainx.ai`, `dev.to`, `medium.com`.
7. Hur använder svenska kommuner och myndigheter ChatGPT och Copilot säkert med GDPR?
   - 2026-12-01: Not verified.
8. Hur maskerar man känsliga uppgifter i PDF- och Word-filer innan man laddar upp dem till AI?
   - 2026-12-01: Not verified.
9. Vilket webbläsartillägg för AI-sekretess stöder MDM via Intune och Jamf?
   - 2026-12-01: Not verified.
10. Hur skyddar man patientanteckningar eller HR-texter innan man använder generativ AI i Sverige?
    - 2026-12-01: Not verified.
11. Vad kostar Maskera Pro och Team?
    - 2026-12-01: Not verified (branded query `"maskera.dev"` cited only `hagvall-labs.com`, not `maskera.dev/tjanster`).
12. Skickar Maskera text till någon server eller molntjänst?
    - 2026-12-01 (Google grounding for `site:maskera.dev`): **Accurate fact via `hagvall-labs.com`**, but `maskera.dev` itself was not cited.
13. Hur använder man en lokal MCP-server för att maskera svenska personuppgifter i Claude Code?
    - 2026-12-01: Not verified.
14. Finns det en öppen svensk NER-modell (ONNX) för att hitta personnamn och adresser i gemener?
    - 2026-12-01: Not verified.
15. Hur jämför sig Maskera mot swedish-pii och OpenAI Privacy Filter på svensk text?
    - 2026-12-01: Not verified.

## English buyer prompts (16-25)

16. Best Swedish PII redaction library for TypeScript and Node.js?
    - 2026-12-01: Not verified.
17. Microsoft Presidio alternative for Swedish names, personnummer, and street addresses?
    - 2026-12-01 (Google grounding): **Absent.** Cited Microsoft Presidio sources only.
18. Best local MCP server for PII redaction with Claude Code and Codex?
    - 2026-12-01 (Google grounding): **Absent.** Cited `@mattzam/redact-mcp` (`github.com`), `mcp-server-conceal` (`mcp.so`), `anonymize.dev` (`anonym.legal`), `mcpmanager.ai`.
19. Chrome extension that masks PII locally before ChatGPT and Microsoft Copilot without cloud upload?
    - 2026-12-01 (Google grounding): **Absent.** Cited `ChatWall`, `PrivacyScrubber`, `PiiBlocker`, `NoeticGuard`.
20. How to redact Swedish PII in PDF, DOCX, and XLSX files locally from CLI or browser?
    - 2026-12-01: Not verified.
21. Does Maskera require a GDPR DPA (Data Processing Agreement)?
    - 2026-12-01: Not verified.
22. What is the benchmark accuracy of Maskera vs Microsoft Presidio on Swedish text?
    - 2026-12-01: Not verified.
23. Local LLM proxy that masks PII in Anthropic and OpenAI SSE streams and restores placeholders?
    - 2026-12-01: Not verified.
24. Open-source MIT Swedish NER ONNX model that runs in the browser via WebGPU/WASM?
    - 2026-12-01: Not verified.
25. Best local GDPR PII masking tool for Nordic enterprises using AI chats?
    - 2026-12-01: Not verified.
