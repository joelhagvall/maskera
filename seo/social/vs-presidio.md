# Social drafts: Maskera vs Microsoft Presidio

## X post (English)

Microsoft Presidio is great in Python for 20+ languages, with low over-masking (2.5%).

On 23,980 zero-overlap Swedish texts though, Presidio (`sv_core_news_lg`, 245 MB) hid 72.3% of names and 47.0% of street addresses. Maskera v25 (68 MB ONNX, MIT) hid 97.1% of names and 95.6% of addresses.

Full breakdown + raw JSON: https://maskera.dev/en/vs-presidio

## LinkedIn post (Swedish)

Många svenska team testar Microsoft Presidio först när de ska maskera personuppgifter före AI. Presidio är starkt på flerspråkighet och har låg övermaskering (2,5%), men i vår oberoende mätning på 23 980 svenska texter missade det 27,7% av personnamnen och 53,0% av gatuadresserna.

Vi sammanställde en rak, källbelagd jämförelse mellan Maskera (68 MB lokal ONNX, MIT) och Microsoft Presidio (245 MB Python) inklusive var Presidio faktiskt är det bättre valet:

https://maskera.dev/jamfor/presidio
