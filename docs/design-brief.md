# Design brief — roadmap that originated ui-redesign-studio

> This is the original deep-research roadmap (December 2026) that guided the build.
> Some of its API claims were **corrected against the live OpenRouter API** during implementation:
> seed/	emperature are silently ignored (not 400) on OpenRouter, openrouter_key_limit arrives as **403**
> (not 402), /api/v1/key reports a per-key cap (not account credit), and media_type is always present.
> The authoritative contract is eferences/OPENROUTER-API.md. Embedded diagrams were removed to keep the repo lean.

# **Arquitetura e Roadmap Técnico: Agent Skill de Redesign de UI com Google Nano Banana 3 via OpenRouter**

Construir uma Agent Skill capaz de exportar telas de um aplicativo, gerar três variações visuais por tela usando o Google Nano Banana 3 (google/gemini-nano-banana-3) via OpenRouter, apresentar uma galeria local para aprovação humana e compilar uma pasta de handoff com instruções de navegação, alterações de código e imagem de referência exige tratar a skill como um sistema local modular — e não como um prompt isolado em Markdown. A arquitetura mais resiliente separa rigidamente três camadas: a orquestração cognitiva conduzida pelo agente de código (via SKILL.md, seguindo o padrão aberto da Agentic AI Foundation), scripts determinísticos em Node.js 24/26 LTS responsáveis por análise de repositório, captura, pré-processamento de imagem, chamadas de API e servidor HTTP local, e uma interface web offline dedicada exclusivamente à revisão humana (Human-in-the-Loop)  
1  
.  
Quatro restrições e descobertas técnicas verificadas em dezembro de 2026 moldam decisivamente o projeto. Primeiro, o google/gemini-nano-banana-3 (lançado em disponibilidade geral em 8 de dezembro de 2026\) suporta a API dedicada POST /api/v1/images do OpenRouter para retorno exclusivo de imagem (b64\_json), mas limita n a 1 por chamada e a documentação do Google Cloud adverte para não enviar parâmetros como seed e temperature (que retornam erro) — obrigando a geração das três variações a operar via três requisições concorrentes com eixos de prompt estruturalmente distintos  
5  
. Segundo, o tier de resolução 2K entrega o melhor equilíbrio para interfaces (US\$ 0,0504 de saída de imagem por geração, resultando em \~US\$ 0,16 por tela com 3 variações na modelagem base), evitando microtipografia borrada documentada em 1K na família Nano Banana e o custo mais que dobrado de 4K, ao passo que a Batch API do OpenRouter não deve ser usada com input\_references para edição de imagens  
6  
. Terceiro, o servidor da galeria local precisa rodar desacoplado do shell do agente (para contornar o teto de 600 segundos do comando Bash em agentes como Claude Code) e blindado contra vulnerabilidades reais de CSRF e XSS já registradas em servidores de revisão de skills  
12  
. Quarto, para que a pasta final aponte com precisão como navegar até cada tela e quais arquivos alterar, o mapeamento estático de rotas e árvore de componentes via AST precisa ocorrer *antes* da captura, alimentando um manifesto único (manifest.json) de ponta a ponta  
15  
.  
Como o google/gemini-nano-banana-3 foi lançado em 8 de dezembro de 2026, ainda não existem benchmarks acadêmicos independentes avaliando fidelidade de redesign de UI especificamente para essa versão; as métricas de preço, latência, limites e capacidades utilizadas neste roadmap baseiam-se na documentação oficial do Google Cloud/AI Studio, na telemetria e referência pública do OpenRouter e em guias técnicos de integradores  
5  
. A arquitetura descrita a seguir absorve essa maturidade inicial por meio de descoberta dinâmica de parâmetros em tempo de execução e suporte nativo a troca de modelo sem reescrever o pipeline  
20  
.  
![][image1]  
O elo que sustenta a confiabilidade desse pipeline é o trilho lateral de estado local (manifest.json e decisions.json). Sem o manifesto gerado a partir do repositório antes das capturas, a galeria exibiria apenas imagens soltas e o estágio final não teria âncora estrutural para responder *"como chegar nessa tela"* nem *"quais códigos mudar"* sem especulação. Ao acoplar captura, geração, curadoria e diff sobre artefatos persistidos em disco, cada etapa torna-se também retomável (*resumable*): se uma chamada falhar no meio de um lote ou o navegador for fechado durante a revisão, nenhuma imagem já paga ou aprovação registrada se perde  
20  
.

## **1\. Arquitetura do Pacote Agent Skill e Portabilidade Multi-Agente**

O padrão aberto Agent Skills — originado pela Anthropic em 2025 e doado em outubro de 2026 à Agentic AI Foundation (AAIF) da Linux Foundation, sob governança neutra ao lado do MCP e do AGENTS.md — define uma skill como um diretório versionável contendo obrigatoriamente um arquivo SKILL.md acompanhado por pastas opcionais scripts/, references/ e assets/  
1  
. O carregamento opera por divulgação progressiva (*progressive disclosure*) em três níveis: na inicialização da sessão, o agente lê apenas os campos name e description (\~100 tokens); ao ativar a skill, carrega o corpo do SKILL.md (recomendado abaixo de 500 linhas / 5.000 tokens); e só acessa arquivos em references/ ou executa programas em scripts/ sob demanda  
1  
.  
Para esta skill — batizada aqui de ui-redesign-studio — uma salvaguarda importante de frontmatter é incluir disable-model-invocation: true nos ambientes que suportam essa extensão de host (como Claude Code e Cursor)  
26  
. Como o fluxo dispara chamadas pagas no OpenRouter, aciona automação de browser e sobe um servidor HTTP local, impedir a ativação espontânea pelo modelo evita gastos acidentais em conversas casuais sobre CSS  
26  
. O usuário invoca a skill explicitamente (por exemplo, /ui-redesign-studio "modernizar visual para estilo editorial escuro, manter densidade de tabelas"). Mesmo quando um agente aceita abreviações no frontmatter, recomenda-se preencher todos os campos obrigatórios da especificação aberta (name e description, além dos opcionais license, compatibility e metadata com valores estritamente em string) mantendo disable-model-invocation e argument-hint como extensões de conveniência para hosts compatíveis  
1  
.

```
---
name: ui-redesign-studio
description: >-
  Captura telas do app (web ou mobile), gera 3 variações visuais por tela via
  Google Nano Banana 3 no OpenRouter a partir da intenção do usuário, abre uma
  galeria local interativa para aprovar ou cancelar cada variante e cria uma
  pasta de handoff com rota de navegação, arquivos/códigos a alterar e imagem de
  referência. Acionar apenas quando o usuário solicitar redesign visual guiado
  de telas existentes com curadoria antes da codificação.
license: Apache-2.0
compatibility: >-
  Requer Node.js >= 24 LTS, variável OPENROUTER_API_KEY, acesso HTTPS a
  openrouter.ai e Playwright (web) ou Maestro (mobile) para captura automática.
disable-model-invocation: true
argument-hint: "[intenção de redesign] [--screens <glob|lista>] [--res 2K|1K]"
metadata:
  version: "1.0.0"
  default-image-model: "google/gemini-nano-banana-3"
  hitl-mode: "local-http-with-static-fallback"
---
```

Para os scripts determinísticos em scripts/, a escolha mais pragmática em 2026 é **TypeScript executado nativamente em Node.js 24 LTS ou Node.js 26 LTS**  
4  
. Com a estabilização do *type stripping* nativo a partir do Node 24.12+, comandos como node scripts/generate-variants.ts rodam sem etapa de compilação, sem ts-node e sem exigir que desenvolvedores web/mobile mantenham um ambiente Python paralelo apenas para a skill  
4  
. Duas regras técnicas do *type stripping* nativo precisam ser obedecidas nos scripts: empregar exclusivamente sintaxe apagável (evitar enum, namespace e propriedades de parâmetro em construtores, substituindo por objetos as const e interfaces) e não depender de aliases de tsconfig.json  
4  
.

| Caminho no Diretório da Skill | Responsabilidade Técnica | Nível de Carregamento | Dependências Externas |
| :---- | :---- | :---- | :---- |
| SKILL.md | Metadados YAML e protocolo de orquestração em 5 fases (\< 400 linhas) 1 | Startup (metadados) \+ Ativação (corpo) | Nenhuma |
| scripts/discover-screens.ts | Extrai rotas, telas, árvore de componentes e tokens de estilo via AST 15 | Sob demanda (Fase 1\) | ts-morph (opcional; fallback glob/regex) |
| scripts/capture-web.ts | Captura determinística Playwright com storageState, máscara PII e árvore A11y 17 | Sob demanda (Fase 1 Web) | playwright, sharp |
| scripts/capture-mobile.ts | Gera/executa fluxos YAML do Maestro (RN/Expo) ou coleta saídas do Flutter 32 | Sob demanda (Fase 1 Mobile) | CLI maestro ou flutter |
| scripts/generate-variants.ts | Descoberta de endpoint, checagem de créditos, pool concorrente e client OpenRouter NB3 7 | Sob demanda (Fase 3\) | Zero deps (fetch nativo) \+ sharp |
| scripts/review-server.ts | Servidor HTTP local node:http blindado \+ exportador \--static offline 14 | Sob demanda (Fase 4\) | Zero deps (node:http, node:crypto, node:fs) |
| scripts/build-handoff.ts | Valida decisions.json, copia imagens aprovadas e monta a estrutura da pasta final | Sob demanda (Fase 5\) | Zero deps (ou fetch para diff via API) |
| references/PROMPTING-NB3.md | Fórmula de compilação de prompt do Nano Banana 3, 3 eixos e regra de âncora 37 | Sob demanda (Fase 2\) | Nenhuma |
| references/OPENROUTER-API.md | Contrato JSON de /api/v1/images, códigos HTTP e política de fallback 7 | Sob demanda (Fase 3\) | Nenhuma |
| references/HANDOFF-SCHEMA.md | Template estrito de INSTRUCTIONS.md, DESIGN\_DELTA.md e code-changes.json 38 | Sob demanda (Fase 5\) | Nenhuma |
| assets/gallery.html | SPA Vanilla HTML/CSS/JS offline (grade, swipe slider, onion-skin, lupa, atalhos) 39 | Servido pelo review-server.ts | Zero CDNs / zero build |

Para que uma única fonte funcione em todos os agentes modernos de codificação, a convenção convergente de 2026 é versionar a pasta canônica em .agents/skills/ui-redesign-studio/ no repositório (ou \~/.agents/skills/ no escopo pessoal) e expô-la via symlink em .claude/skills/ui-redesign-studio/ quando a equipe usa Claude Code  
2  
. Todas as referências dentro do SKILL.md devem permanecer a um único nível de profundidade, sem cadeias aninhadas entre documentos de referência  
1  
.

| Plataforma de Agente | Diretório no Projeto | Diretório Pessoal | Invocação Explícita | Suporte a .agents/skills/ |
| :---- | :---- | :---- | :---- | :---- |
| Claude Code | .claude/skills/\<nome\>/ 2 | \~/.claude/skills/\<nome\>/ 2 | /ui-redesign-studio 2 | Via symlink documentado 25 |
| Cursor | .agents/skills/ ou .cursor/skills/ 2 | \~/.agents/skills/ ou \~/.cursor/skills/ 2 | Menu / no Agent Chat 2 | Nativo (também lê .claude/skills/) 2 |
| OpenAI Codex CLI | .agents/skills/\<nome\>/ 2 | \~/.agents/skills/\<nome\>/ 2 | \$ui-redesign-studio ou /skills 2 | Nativo 2 |
| Gemini CLI / Antigravity | .agents/skills/ ou .gemini/skills/ 2 | \~/.agents/skills/ ou \~/.gemini/skills/ 2 | Confirmação após descoberta / /skills 2 | Nativo (precedência sobre .gemini/skills/) 2 |
| GitHub Copilot (VS Code) | .github/skills/, .claude/skills/, .agents/skills/ 2 | \~/.copilot/skills/\<nome\>/ 2 | Menu / no Chat 2 | Nativo 2 |

## **2\. Integração de Produção com Google Nano Banana 3 via OpenRouter**

O Google Nano Banana 3 opera no OpenRouter sob o identificador google/gemini-nano-banana-3, com janela de contexto de 131.072 tokens, atendido por dois provedores redundantes na telemetria do OpenRouter (dezembro de 2026): Google AI Studio (latência mediana P50 de 13,95s; disponibilidade de 100%) e Google Vertex (latência ponta a ponta de 18,74s; disponibilidade de 100%), com 99,99% de disponibilidade agregada em 3 dias  
5  
. Recursos introduzidos na geração 3 tornam o modelo bem adaptado ao redesign de telas existentes: recoloração orientada por códigos hexadecimais no prompt, reestilização tipográfica por nome de fonte, fidelidade elevada de texto renderizado em peças densas, suporte a até 14 imagens de referência simultâneas e preservação espacial superior em edições direcionadas  
7  
.  
A primeira decisão de integração envolve o endpoint. Embora o OpenRouter exponha o modelo na superfície de Chat Completions (POST /api/v1/chat/completions, exigindo modalities: \["image", "text"\] e image\_config), a arquitetura ideal para esta skill é a **API dedicada de Imagens (**POST https\://openrouter.ai/api/v1/images**)**  
5  
. Como o objetivo explícito é receber **apenas a imagem** — evitando prosa conversacional indesejada ou erros HTTP 400 (Gemini could not generate an image (STOP)) quando o prompt parece uma pergunta em vez de uma ordem imperativa —, o endpoint /api/v1/images entrega um contrato direto com a imagem em data\[0\].b64\_json (padrão) ou data\[0\].url (URL assinada válida por 24 horas) e o custo real faturado em usage.cost  
7  
.

```json
{
  "model": "google/gemini-nano-banana-3",
  "prompt": "Redesign the visual styling of the app screen in Image 1 to a crisp minimalist dark editorial interface using surface #0F1115, elevated cards #181C22, primary text #F4F5F7, and accent #3B82F6. Use Inter for UI labels and tabular numbers. Keep the exact navigation bar, card hierarchy, data values, and quoted labels ('Resumo', 'Saldo disponível', 'Transferir') from Image 1 unchanged. Match the button radius, elevation, and typography system from Image 2 without copying Image 2's content or layout. Output only the clean app UI screen with no browser chrome, no device bezels, and no watermarks.",
  "resolution": "2K",
  "aspect_ratio": "16:9",
  "response_format": "b64_json",
  "n": 1,
  "input_references": [
    {
      "type": "image_url",
      "image_url": {
        "url": "data:image/webp;base64,<BASE64_TELA_ORIGINAL>"
      }
    },
    {
      "type": "image_url",
      "image_url": {
        "url": "data:image/webp;base64,<BASE64_ANCORA_DE_ESTILO_OPCIONAL>"
      }
    }
  ],
  "provider": {
    "data_collection": "deny"
  }
}
```

Cinco comportamentos documentados da API do OpenRouter e do gemini-nano-banana-3 precisam ser encapsulados em scripts/generate-variants.ts para evitar falhas silenciosas ou erros HTTP 400 em produção:

1. **Limite** n \= 1 **e proibição de** seed**/**temperature: Provedores de imagem única como o Google AI Studio rejeitam n \> 1 (o guia oficial do OpenRouter para google/gemini-nano-banana-3 especifica n: integer 1-1)  
2. 6  
3. . Adicionalmente, o Google Cloud Model Garden alerta expressamente para **não enviar** temperature**,** top\_p**,** top\_k**,** seed **ou** logprobs ao gemini-nano-banana-3, pois esses campos não são suportados e causam erro  
4. 8  
5. . As três variações precisam, portanto, nascer de três chamadas independentes com prompts intencionalmente diferenciados.  
6. **Incompatibilidade do Batch API com edição de imagens**: Ainda que a Gemini API ofereça 50% de desconto em modo Batch (US\$ 0,0168 em 1K e US\$ 0,0252 em 2K), a documentação da Batch API do OpenRouter instrui explicitamente a utilizar a **API síncrona de Imagens** sempre que houver edições ou input\_references  
7. 6  
8. . O orçamento da skill deve portanto considerar exclusivamente a tarifa padrão síncrona.  
9. **Detecção binária do formato (**JPEG **vs** PNG**)**: No Nano Banana 3, imagens opacas retornam por padrão em JPEG e transparentes em PNG, enquanto o OpenRouter pode omitir o campo media\_type em respostas raster PNG  
10. 8  
11. . O script deve inspecionar data\[0\].media\_type e os *magic bytes* do buffer decodificado (89 50 4E 47 para PNG, FF D8 FF para JPEG, 52 49 46 46 para WebP) antes de gravar a extensão correta em disco.  
12. **Descoberta pré-voo e estratégia de fallback**: Antes de consumir créditos, generate-variants.ts executa duas chamadas GET gratuitas — GET /api/v1/key (valida a chave e consulta saldo/teto limit\_remaining) e GET /api/v1/images/models/google/gemini-nano-banana-3/endpoints (lê dinamicamente supported\_parameters por provedor para nunca enviar campos não suportados)  
13. 21  
14. . Caso ocorra indisponibilidade ou HTTP 404 do modelo padrão, o cliente aceita troca explícita via flag (como \--fallback-model google/gemini-nano-banana-2.1) ou fallback automático controlado para /api/v1/chat/completions se o endpoint de imagens recusar o slug  
15. 21  
16. .  
17. **Tratamento granular de** 402**,** 429**,** 502 **e privacidade**: Em respostas HTTP 402, o cliente deve inspecionar error.metadata.limit\_source: openrouter\_credits e openrouter\_key\_limit exigem abortar imediatamente o lote, enquanto openrouter\_in\_flight\_budget indica excesso de requisições simultâneas consumindo a margem em voo — devendo respeitar o cabeçalho Retry-After e reduzir a concorrência  
18. 34  
19. . Erros 429 e 502 (falha upstream não faturada) usam backoff exponencial com jitter  
20. 7  
21. . Sob a ótica de privacidade, o OpenRouter informa que roteamento regional EU (*EU In-Region*) não está disponível para google/gemini-nano-banana-3; embora o tier pago da Gemini API declare não usar payloads para treinamento e provider.data\_collection: "deny" exclua endpoints de treinamento, políticas de retenção zero (zdr: true) variam por rota de imagem, tornando indispensável mascarar dados sensíveis localmente antes do envio  
22. 7  
23. .

### **Modelagem Quantitativa de Custo e Tempo de Execução**

Para dimensionar o tier de resolução padrão e o paralelismo do cliente HTTP sem adivinhação, o modelo a seguir combina as tarifas oficiais publicadas em dezembro de 2026 (US\$ 1,50 por 1M tokens de entrada; US\$ 30,00 por 1M tokens de imagem de saída — correspondendo oficialmente a 1.120 tokens / US\$ 0,0336 em 1K, 1.680 tokens / US\$ 0,0504 em 2K, US\$ 0,1130 em 4K e US\$ 0,3402 em 8K) com uma estimativa operacional de \~1.920 tokens de entrada por requisição base (1 screenshot \~1.120 tokens \+ \~800 tokens de prompt) e um cenário ampliado com imagem âncora \+ 600 tokens de *thinking* a US\$ 7,50/1M  
5  
. Como o OpenRouter publica apenas a mediana agregada P50 de 13,95s (Google AI Studio, tier padrão 1K) sem desdobramento específico por resolução, a projeção temporal em 2K utiliza o ponto médio de 25s da faixa de 15–40s reportada por integradores da API do Nano Banana 3 (Flux1), aplicando um fator conservador de 1,15x para jitter sob concorrência  
5  
.  
![][image2]  
A comparação quantitativa define os padrões de engenharia da skill com clareza. Migrar de 1K para 2K acrescenta apenas US\$ 0,05 por tela na modelagem base — passando de 3 × (US\$ 0,0336 \+ US\$ 0,0029) ≈ US\$ 0,11 para 3 × (US\$ 0,0504 \+ US\$ 0,0029) ≈ US\$ 0,16 por tela —, mas entrega dimensões nativas de 2720×1530 (16:9) ou 1530×2720 (9:16), mitigando a fragilidade de texto pequeno borrado registrada em 1K na família Nano Banana  
10  
. Já 4K e 8K são contraproducentes nesta etapa: 4K eleva o custo estimado por tela em \~117% (para US\$ 0,35/tela) sem retorno proporcional para especificação de código, enquanto 8K (US\$ 0,3402 por imagem) pode produzir respostas de 60–75 MB exigindo timeouts de 300 segundos segundo documentação de integradores, além de somar relatos preliminares de suavização em upsampling no fórum da Gemini API  
9  
.  
No eixo temporal, a execução sequencial (C=1) torna o fluxo lento demais para uso interativo, levando cerca de 18,8 minutos estimados para 15 telas em 2K  
11  
. Um pool com concorrência limitada em C=4 **ou** C=5 reduz o mesmo lote para aproximadamente 4,3 minutos — permanecendo abaixo do teto foreground de 600 segundos (BASH\_MAX\_TIMEOUT\_MS) do Claude Code e evitando os bloqueios de openrouter\_in\_flight\_budget e picos de 429 gerados por rajadas ilimitadas  
11  
. Para aplicativos maiores (≥ 35–40 telas, que tendem a exceder 10 minutos mesmo em C=5), o gerador deve operar automaticamente em processo desacoplado gravando cada imagem em disco assim que concluída, junto a um log JSONL de progresso legível pelo agente  
20  
.

## **3\. Captura Determinística de Telas, Mapeamento de Código e Engenharia de Imagem**

O erro mais comum em ferramentas visuais acopladas a IA é capturar screenshots de forma desconectada do código-fonte. Como a pasta final exige explicar **como chegar em cada tela** e **quais códigos mudar**, a Fase 1 inverte a ordem convencional: primeiro constrói o **Grafo de Telas e Código (**manifest.json**)** a partir do repositório e, em seguida, guia o adaptador de captura por esse manifesto.

### **Descoberta Estática via AST e Extração de Tokens Atuais**

Em projetos TypeScript/JavaScript (Next.js App Router/Pages, React Router, Remix, Vue/Nuxt, Expo Router), scripts/discover-screens.ts analisa o repositório com ts-morph — um wrapper sobre a API do compilador TypeScript que resolve aliases de tsconfig.json e mapeia grafos de imports e símbolos com precisão de compilador  
15  
. Para cada rota descoberta, o script percorre recursivamente os imports locais (filtrando node\_modules) para registrar o arquivo de entrada da página (entryFile), os layouts ancestrais (layout.tsx, \_layout.tsx), os componentes filhos renderizados (componentFiles) e as folhas de estilo associadas (styleFiles), seguindo a mesma disciplina estrutural de ferramentas como dependency-cruiser e Floorplan  
60  
. Em apps React com roteamento altamente dinâmico, o manifesto pode ainda ser enriquecido opcionalmente em tempo de desenvolvimento com ferramentas de mapeamento DOM-para-código como react-grab  
63  
. Em paralelo, a descoberta localiza arquivos de design system existentes — DESIGN.md, blocos @theme do Tailwind v4, tailwind.config.\*, variáveis :root CSS ou ThemeData/ColorScheme em Flutter — preservando a linha de base estilística para o prompt e para o diff final  
38  
.

### **Captura Multi-Plataforma e Sanitização Obrigatória de PII**

Orientada pelo manifest.json, a skill executa o adaptador apropriado ao stack do projeto, registrando ao lado de cada screenshot a receita de navegação (URL, estado autenticado, cliques necessários ou modal aberto) e, em aplicações web, um snapshot compacto da **árvore de acessibilidade (A11y tree)** — que entrega os textos literais exatos de botões, títulos e abas sem depender de OCR e sem o peso ou risco de segredos ocultos de um dump completo de HTML  
17  
.

| Plataforma Alvo | Motor de Captura | Estratégia de Navegação e Estado | Controles de Determinismo e Qualidade | Sanitização de Privacidade (PII) |
| :---- | :---- | :---- | :---- | :---- |
| Web (Next.js, React, Vue, Svelte) | Playwright (Chromium) 31 | Reúso de processo de browser com browserContext isolado e storageState.json pré-autenticado 31 | Aguardar estado real de prontidão (sumiço de skeletons \+ document.fonts.ready), animations: 'disabled', caret: 'hide', neutralizar fixed/sticky e pré-scroll para lazy-load 31 | Playwright mask: \[locators\] sobre .pii, \[data-sensitive\], emails e tokens com política *fail-closed* antes de gerar o buffer 17 |
| React Native / Expo | Maestro YAML Flows (ou Detox) 33 | Fluxos declarativos \- openLink / \- tapOn \+ \- takeScreenshot em *development build* (expo-dev-client, não Expo Go) 33 | \- waitForAnimationToEnd; congelar barra de status (xcrun simctl status\_bar override no iOS / Android sysui\_demo\_allowed às 12:00 e bateria 100%); cropOn para modais 33 | Massa sintética determinística no ambiente de captura; nunca executar em contas de produção 68 |
| Flutter | integration\_test / Patrol 32 | binding.takeScreenshot() ao longo do roteiro de integração em emulador ou simulador 32 | Desativar banners de debug e animações contínuas; capturar na maior resolução suportada pela viewport alvo 32 | Fixtures sintéticos isolados no teste de integração 74 |
| Legado / Desktop / Offline | Importação Manual (./screens-input/) | Manifesto manual opcional screens.yaml associando cada imagem a rota, passos e arquivos | Normalização automática de resolução e aspect ratio via sharp | Confirmação explícita do usuário sobre ausência de dados pessoais |

Dois cuidados operacionais no Playwright previnem incidentes graves: jamais gravar storageState.json dentro da árvore versionada do Git (pois contém cookies ativos e tokens de autenticação) e sempre inspecionar document.documentElement.scrollHeight antes de usar fullPage: true, visto que guias de automação com Playwright documentam um teto típico de **16.384 pixels de altura** na textura do backend de renderização por software do Chromium headless, acima do qual a captura se repete ou trunca  
67  
. Em páginas extensas, fatiar o documento em faixas lógicas de viewport (dobra principal \+ seções sequenciais) evita tanto o truncamento do Chromium quanto imagens excessivamente estreitas para o Nano Banana 3  
67  
.

### **Alinhamento Geométrico e Orçamento de Payload Base64**

O Nano Banana 3 aceita exatamente 14 proporções pré-definidas (1:1, 1:4, 1:8, 2:3, 3:2, 3:4, 4:1, 4:3, 4:5, 5:4, 8:1, 9:16, 16:9, 21:9) além de auto, rejeitando qualquer razão fora dessa lista com HTTP 400 (sem cobrança)  
7  
. Em paralelo, a API de Imagens do OpenRouter retorna HTTP 413 (*Request payload too large*) em requisições grandes, e a documentação de limites multimodais da própria plataforma (como no guia *multimodal decisions*) relata aceitação em torno de 10 MB de corpo JSON, falha 422 com imagens de 12 MB e 413 com 16 MB — lembrando que a codificação Base64 adiciona 33,3% de sobrecarga ao tamanho binário  
7  
.  
![][image3]  
Essas medições justificam duas regras determinísticas no pré-processador sharp antes de qualquer chamada ao OpenRouter:

1. **Alinhamento Zero-Distorção de Viewport**: No Playwright, adotar viewports alinhados em 0,0% aos presets do modelo — 1440×810 (16:9) para desktop, 768×1024 (3:4) para tablet e 396×704 (9:16) para mobile — em vez de 1440×900 ou 393×852  
2. 11  
3. . Quando o screenshot provém de um simulador iOS/Android com tela fixa (393×852 ou 360×800, com desvios de \-18% a \-20%) ou de importação manual, o script aplica *padding* simétrico via sharp até o preset exato 9:16 (ou envia aspect\_ratio: "auto", que segue a proporção da primeira imagem de referência) e recorta a margem após receber a variante gerada  
4. 11  
5. . Para fluxos mobile roláveis longos, o preset estendido 1:4 (390×1560) do Nano Banana 3 permite capturar telas compridas sem achatamento  
6. 7  
7. .  
8. **Normalização de Payload para WebP**: Antes de converter qualquer referência em Base64, redimensionar a maior aresta para no máximo 2048 px e codificar em **WebP qualidade 90** (formato aceito nativamente pelo Nano Banana 3\)  
9. 8  
10. . Mesmo enviando duas imagens simultâneas (tela original \+ âncora de estilo), o payload JSON fica próximo de \~1,20 MB — com ampla margem abaixo da faixa de risco 422/413  
11. 11  
12. .

## **4\. Compilador de Prompts para 3 Variações e Consistência Cross-Screen**

Traduzir uma intenção aberta do usuário (*"deixar o app mais limpo, cara de fintech moderna, menos ruído nos cards"*) em prompts que o Google Nano Banana 3 execute com precisão sobre telas reais é o coração cognitivo da skill. O guia oficial de prompting do Google para o Nano Banana 3 e o tutorial da API no OpenRouter convergem em cinco regras que devem ser aplicadas sistematicamente em references/PROMPTING-NB3.md  
20  
: declarar a transformação desejada antes de listar o que permanece intacto (Mudança → Alvo → Especificação → Preservação); fornecer valores concretos (códigos HEX exatos e nomes de fontes reais, pois o modelo honra cores hexadecimais e tipografia nomeada com fidelidade); citar literalmente entre aspas os rótulos críticos da tela extraídos da árvore A11y para evitar texto fictício ou tradução acidental; priorizar *framing* positivo reservando negativas para exclusões cirúrgicas (*"no browser chrome, no device bezels, no watermarks"*); e repetir integralmente as regras de marca e preservação em cada chamada, já que /api/v1/images é *stateless*  
17  
.

### **Como a Skill Monta o Prompt Combinando Intenção do Usuário e Contexto da Tela**

Em vez de repassar a frase bruta do usuário ao modelo de imagem, o agente executa uma etapa de **compilação estruturada do prompt** antes de invocar generate-variants.ts. Primeiro, o agente converte adjetivos amplos da intenção do usuário em um *Design Brief* concreto (paleta semântica com HEX, família tipográfica, acabamento de superfícies e densidade visual), validando esses valores contra o tema atual extraído na Fase 1  
38  
. Em seguida, monta cada prompt final preenchendo cinco blocos obrigatórios por tela e variante:

| Bloco do Prompt Compilado | Origem dos Dados | O Que Explica ao Google Nano Banana 3 |
| :---- | :---- | :---- |
| **1\. Diretiva de Edição & Alvo** | manifest.json (screenName, viewport, platform) | Instrui o modelo a redesenhar a interface da Image 1 como tela funcional limpa, sem moldura de navegador ou celular 37 |
| **2\. Tradução da Intenção do Usuário** | Input do usuário \+ Design Brief compilado pelo agente | Converte a intenção subjetiva em tokens concretos: cores HEX exatas de fundo/cards/acento, fonte web, peso tipográfico, raios e elevação 37 |
| **3\. Delta do Eixo da Variante (A / B / C)** | Matriz de 3 variações da skill | Define o grau permitido de reorganização espacial para aquela chamada específica (conservador, equilibrado ou ousado) |
| **4\. Âncora de Conteúdo & Idioma** | Snapshot A11y da Fase 1 (headings, navItems, ctas) | Lista entre aspas os rótulos exatos da tela (*"Resumo"*, *"Saldo disponível"*, *"Transferir"*) e exige preservação de idioma e números 17 |
| **5\. Cláusula de Preservação & Papel da Âncora** | Regra Keep clause \+ Onda 2 (se ativa) | Trava elementos invariantes da Image 1 e, havendo Image 2, restringe seu uso apenas ao sistema visual (*"borrow ONLY colors, typography, and radii from Image 2; DO NOT copy its layout or text"*) 37 |

### **Matriz Determinística dos 3 Eixos de Variação**

Como n está travado em 1 e parâmetros como seed e temperature retornam erro no Nano Banana 3, disparar três vezes o mesmo prompt desperdiça créditos gerando saídas quase redundantes  
7  
. A skill garante diversidade útil codificando três níveis calibrados de impacto arquitetural no código:

| Variante | Nome do Eixo | Escopo das Alterações no Prompt | Invariantes Preservados | Esforço Estimado em Código |
| :---- | :---- | :---- | :---- | :---- |
| **Variante A** | Evolução Conservadora (*Low Blast Radius*) | Aplica nova paleta (HEX), tipografia, raios de borda, contraste, sombras e espaçamento interno sem alterar a disposição dos blocos | Estrutura exata de grid/colunas, posição de botões, hierarquia de navegação e todos os textos | Baixo (predominantemente tokens CSS / Tailwind @theme e classes de superfície) |
| **Variante B** | Redesign Equilibrado (*Target Intent*) | Executa integralmente a intenção do usuário: reorganiza densidade de cards, cabeçalhos, listas/tabelas e hierarquia visual do CTA primário | Todas as funcionalidades, campos de formulário, rotas de navegação e rótulos essenciais do domínio | Médio (ajustes de tokens \+ refatoração localizada de JSX/layout nos componentes da tela) |
| **Variante C** | Exploração Ousada (*High Impact*) | Propõe nova composição espacial (ex.: barra superior migrada para navegação lateral compacta, bento grid ou novo agrupamento de KPIs) mantendo o objetivo funcional da tela | Propósito de negócio da tela, ações críticas do usuário e idioma/copy principal | Alto (reestruturação de containers e componentes da página) |

### **Consistência Visual Entre Telas via Fluxo em Duas Ondas (Style Anchor)**

Quando um app possui muitas telas geradas de forma independente, o modelo inevitavelmente introduz pequenas variações de contraste, estilo de botões e peso tipográfico entre uma tela e outra. Aproveitando o limite de até 14 input\_references do Nano Banana 3 e a recomendação oficial do Google de rotular o papel de cada referência e ramificar em no máximo 1–2 saltos a partir de um master nítido, a skill adota um **fluxo em duas ondas** sempre que o lote supera 3 telas  
7  
:

1. **Onda 1 (Tela Âncora)**: A skill gera primeiro apenas as 3 variantes da tela mais representativa do app (como Home ou Dashboard, escolhida pelo usuário ou por centralidade no grafo de rotas) e abre a galeria para aprovação rápida dessa tela.  
2. **Onda 2 (Propagação de Sistema Visual)**: A variante aprovada na Onda 1 passa a ser enviada como input\_references\[1\] (Image 2) para todas as demais N \- 1 telas ao lado do print original (Image 1), com instrução explícita para herdar apenas paleta, tipografia, bordas e elevação sem copiar o conteúdo ou layout da âncora  
3. 37  
4. . O acréscimo de custo da segunda imagem de entrada é de aproximadamente US\$ 0,0017 por chamada (\~1.120 tokens × US\$ 1,50/M), elevando substancialmente a coesão visual do conjunto  
5. 5  
6. .

## **5\. Galeria Local de Revisão (Human-in-the-Loop) e Blindagem de Segurança**

Comparar três variações de quinze telas dentro de uma interface de chat em texto degrada a janela de contexto e impede inspeção visual lado a lado  
82  
. O padrão consolidado pela Anthropic no skill-creator (eval-viewer/generate\_review.py) e em arquiteturas *Skill-with-App* de 2026 consiste em **deslocar a curadoria humana para um frontend local dedicado**, persistindo as aprovações em um arquivo estruturado (decisions.json) que o agente lê no turno seguinte  
3  
.  
Uma escolha arquitetural relevante em 2026 é optar por um **servidor HTTP local zero-dependências (**node:http**)** em vez de **MCP Apps** (extensão do protocolo MCP que renderiza widgets HTML em iframes no chat)  
84  
. Segundo análises de implementação da especificação MCP revisada em julho de 2026 (2026-07-28), recursos avançados como App Tools e uploads exigem um servidor MCP remoto HTTPS stateless (com domínio de sandbox derivado de SHA-256 em hosts como o Claude Desktop) e não operam sobre transporte local stdio  
86  
. Em contraste, um servidor node:http empacotado dentro da própria skill — acompanhado de um modo fallback \--static para ambientes remotos ou sem display — funciona offline, abre imagens 2K em largura total sem limites de iframe e opera uniformemente no Claude Code, Cursor, Codex CLI e Gemini CLI  
35  
.

### **Ciclo de Vida Desacoplado Contra Timeouts de Shell**

Em agentes de terminal como Claude Code e Codex, comandos em primeiro plano na ferramenta Bash possuem um limite máximo de **600.000 ms (10 minutos)**, e processos filhos em background sem desacoplamento adequado costumam ser encerrados ao final da chamada da ferramenta  
12  
. Como revisar cuidadosamente dezenas de telas pode facilmente ultrapassar 10 minutos, o servidor local nunca deve bloquear o turno do agente aguardando cliques humanos. O fluxo seguro executa em três etapas:

1. **Inicialização Daemonizada**: O agente roda node scripts/review-server.ts \--session .redesign-session \--detach. O script inicia um processo desacoplado (spawn(..., { detached: true, stdio: 'ignore' }).unref()), escuta exclusivamente em 127.0.0.1 na **porta efêmera** 0 (evitando colisão ou encerramento forçado de outros serviços em portas fixas como 3117  
2. 90  
3. ), salva .redesign-session/server.pid, abre o navegador (open no macOS, xdg-open no Linux, cmd /c start no Windows ou wslview no WSL) e imprime a URL autenticada com o token de sessão antes de retornar imediatamente ao agente.  
4. **Pausa Limpa do Agente**: O agente apresenta a URL ao usuário no chat e encerra o turno, pedindo que o usuário avise (*"revisão concluída"*) após aprovar ou cancelar as telas na galeria.  
5. **Persistência Atômica e Encerramento Automático**: Cada ação na galeria envia POST /api/decisions, que grava em arquivo temporário e aplica rename atômico para decisions.json. Ao clicar em **"Finalizar Revisão"**, o servidor registra "status": "completed", exibe a confirmação na página e encerra o próprio processo após 5 segundos (além de possuir auto-shutdown após 60 minutos de inatividade para evitar processos zumbis). Em ambientes sem navegador local (SSH, containers ou Cowork), a flag \--static .redesign-session/review.html gera um HTML autônomo cujo botão "Exportar Decisões" faz download de decisions.json, replicando o padrão estático do generate\_review.py  
6. 35  
7. .

### **Interface da Galeria ("Uma Página por Tela")**

O arquivo assets/gallery.html é uma aplicação Vanilla HTML/CSS/ES-Module autossuficiente, sem etapas de build e sem dependências de CDNs externos, garantindo carregamento instantâneo e funcionamento offline. A navegação dedica **uma página própria para cada tela** (\#/screen/\<screenId\>), estruturada em três superfícies integradas: uma barra lateral de progresso com status por tela (Pendente, Aprovada · Var B, Cancelada), filtros e soma real dos custos usage.cost retornados pelo OpenRouter; uma área principal com quatro modos de inspeção visual — grade 4-up (Original \+ A, B e C), cortina Antes/Depois via CSS clip-path  
40  
, sobreposição *onion-skin* com controle de opacidade para detectar deslocamentos de layout e lupa 1:1 para conferir legibilidade de microtipografia 2K  
39  
; e uma barra de decisão rápida permitindo **Aprovar Variante A / B / C**, **Cancelar Tela** (excluindo-a da pasta final), registrar uma **Observação para o Código** (ex.: *"aprovar Var B, mantendo o azul* \#0F62FE *no botão principal"*), acionar **Regerar esta tela** via POST /api/regenerate com ajuste pontual de prompt e operar inteiramente por atalhos de teclado (←/→ trocar tela, 1/2/3 focar variante, A aprovar, X cancelar, Espaço alternar Original/Variante).

### **Blindagem de Segurança do Servidor Local**

Uma vulnerabilidade documentada no próprio skill-creator oficial da Anthropic (anthropics/skills\#1982) demonstrou que servidores locais de revisão são superfícies concretas de ataque quando omitem controles básicos: injeção direta de JSON em \<script\> possibilitava XSS, e um endpoint POST /api/feedback sem validação de Host, Origin e Content-Type em porta fixa (3117) permitia que qualquer aba maliciosa aberta no mesmo navegador sobrescrevesse o arquivo de feedback via fetch(..., { mode: "no-cors", headers: { "Content-Type": "text/plain" } }) ou explorasse DNS rebinding  
14  
. Como o decisions.json alimenta diretamente instruções de alteração de código pelo agente (criando risco de *indirect prompt injection*), o servidor local deve implementar cinco controles obrigatórios desde o primeiro dia:

| Vetor de Ataque Local | Como Ocorre em Revisores Ingênuos | Mitigação Obrigatória em scripts/review-server.ts |
| :---- | :---- | :---- |
| CSRF *Cross-Origin* via no-cors | Outra aba dispara POST com Content-Type: text/plain para porta fixa e forja aprovações ou notas maliciosas 14 | Exigir Content-Type: application/json, validar Origin \=== http\://127.0.0.1:\<port\> e exigir cabeçalho X-Session-Token (nonce de 256 bits via node:crypto) 14 |
| DNS Rebinding | Domínio externo resolve para 127.0.0.1 e lê GET /api/session ou envia alterações 14 | Rejeitar com HTTP 403 toda requisição cujo cabeçalho Host não seja estritamente 127.0.0.1:\<port\> ou localhost:\<port\> 14 |
| Colisão de Porta / Varredura | Porta fixa previsível (3117) exposta a varreduras ou conflito com processos do usuário 14 | Bind exclusivo em 127.0.0.1 com porta efêmera 0 (server.listen(0, '127.0.0.1')) |
| XSS via Metadados do Repositório | Interpolação bruta de JSON do manifest.json dentro de \<script\> quebrada por \</script\> 14 | Carregar dados via GET /api/session em modo servidor; no modo \--static, escapar \<, \>, &, \\u2028, \\u2029 e aplicar CSP restritiva (default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline') 14 |
| Path Traversal em Imagens | Rota GET /images/../../.env vaza segredos do projeto | Resolver caminhos com path.resolve, validar startsWith(sessionRoot \+ path.sep) e permitir apenas .png, .jpg, .webp |

## **6\. Compilador de Handoff Pós-Aprovação: De Imagem Aprovada a Instruções de Código Acionáveis**

Converter cada tela aprovada em uma pasta prática com **imagem de referência do que vai virar**, **como chegar nessa tela** e **quais códigos mudar** exige contornar duas limitações conhecidas de modelos multimodais em tarefas *UI-to-Code*. Estudos recentes de tradução de screenshots para código — como o framework *DCGen* (estudo de divisão e conquista de interfaces) e benchmarks de fidelidade e manutenibilidade de UI gerada por MLLMs — evidenciam que processar telas inteiras sem decomposição eleva taxas de omissão, distorção e desalinhamento de elementos (enquanto segmentar a análise melhora a fidelidade), além de induzir degradação de manutenibilidade por excesso de classes arbitrárias hardcoded repetidas fora do sistema de design  
93  
.  
Para evitar esses dois problemas, a Fase 5 da skill opera como um **Compilador de Diff Visual-Código em Dois Níveis**, ancorado simultaneamente em quatro insumos verificados (before.png, reference.png, o subgrafo AST do manifest.json e as notas do revisor em decisions.json):

1. **Consolidação Global de Design System (**DESIGN\_DELTA.md**)**: Antes de gerar os manuais individuais de cada tela, o compilador compara o conjunto de variantes aprovadas contra os tokens originais lidos na Fase 1 (DESIGN.md, Tailwind v4 @theme, variáveis :root ou ThemeData Flutter)  
2. 38  
3. . Todas as mudanças globais recorrentes — nova paleta semântica, escalas tipográficas, bordas e sombras — são sintetizadas primeiro em DESIGN\_DELTA.md (seguindo a estrutura YAML \+ prosa compatível com o linter @google/design.md versão alpha 0.4.0 e exportável para @theme ou CSS vars)  
4. 38  
5. . Dessa forma, as instruções de cada tela passam a referenciar tokens semânticos em vez de espalhar valores HEX arbitrários pelos componentes  
6. 64  
7. .  
8. **Diff Regional Ancorado nos Arquivos Reais (Dividir para Conquistar)**: Para cada tela com decision \=== "approved" em decisions.json, o compilador compara before.png e reference.png por regiões funcionais (Cabeçalho/Navegação, Grid/Layout Principal, Cards/Listas/Tabelas, Formulários/CTAs e Modais/Estados), cruzando cada diferença visual exclusivamente com os arquivos reais mapeados em manifest.json (entryFile, componentFiles, styleFiles) e aplicando as observações escritas pelo usuário na galeria  
9. 15  
10. . Sempre que uma mudança visual exigir editar um componente compartilhado (como Button.tsx ou AppShell.tsx), o documento sinaliza explicitamente o **raio de impacto (*blast radius*)** sobre outras páginas do repositório  
11. 95  
12. .

### **Estrutura da Pasta Final Exportada Apenas para Telas Aprovadas**

Telas marcadas como *Canceladas* na galeria ficam registradas apenas no histórico interno de .redesign-session/ e não entram no pacote final. Para as telas aprovadas, scripts/build-handoff.ts e o compilador multimodal produzem a pasta redesign-handoff/, desenhada para ser consumida tanto por desenvolvedores humanos quanto por coding agents em sessões limpas:

| Caminho em redesign-handoff/ | Conteúdo e Papel Operacional | Consumidor Principal |
| :---- | :---- | :---- |
| INDEX.md | Sumário executivo: telas aprovadas vs canceladas, sequência recomendada de implementação (tokens globais → componentes compartilhados → telas específicas) e mapa de impacto | Tech Lead / Agente Orquestrador |
| DESIGN\_DELTA.md | Diff consolidado de design system no formato DESIGN.md (YAML de tokens \+ prosa normativa) com bloco sugerido de @theme / CSS vars / ThemeData 38 | Desenvolvedor / Agente Frontend |
| manifest.approved.json | Índice JSON estruturado de todas as telas aprovadas, arquivos-fonte vinculados, notas do usuário e metadados da geração | Automação / Scripts / CI |
| screens/\<nn\>-\<slug\>/reference.png | Cópia fiel da variante aprovada no Nano Banana 3 ("o que vai virar") | Referência visual humana e multimodal |
| screens/\<nn\>-\<slug\>/before.png | Print original capturado na Fase 1 para conferência antes/depois | Auditoria e comparação visual |
| screens/\<nn\>-\<slug\>/INSTRUCTIONS.md | Guia padronizado em 5 seções: (1) **Como chegar na tela** (URL, perfil/auth, cliques, seed/mock); (2) **Diff visual por região**; (3) **Arquivos e símbolos exatos a alterar**; (4) **Plano passo a passo de mudança de código**; (5) **Critérios de aceite visual** | Desenvolvedor / Coding Agent |
| screens/\<nn\>-\<slug\>/code-changes.json | Especificação tipada por arquivo (filePath, componentSymbol, changeType: token\|layout\|style\|structure, blastRadius: local\|shared, instructions) | Coding Agents / Automação de PR |
| screens/\<nn\>-\<slug\>/navigation.spec.ts | Script reproduzível de navegação (Playwright ou fluxo Maestro YAML) derivado da captura, permitindo abrir a tela diretamente ou validar regressão pós-implementação 33 | QA / Verificação de entrega |

### **Escolha do Modelo Multimodal para o Diff Visual-Código**

Uma vantagem estrutural do formato Agent Skill é permitir dois modos de execução para a Fase 5 sem alterar a estrutura da pasta de saída. No **Modo Nativo do Agente Host** (custo incremental de US\$ 0 no OpenRouter), o próprio agente onde o usuário acionou a skill — como Claude Code (Claude Opus 5.5 / Sonnet 5.5), Cursor, Codex (GPT-6.3 Astra) ou Gemini CLI — lê diretamente before.png, reference.png e o código-fonte local com acesso nativo ao sistema de arquivos  
96  
. Já no **Modo Batch via OpenRouter API**, útil quando 20–40+ telas são aprovadas e deseja-se paralelizar a redação dos handoffs sem saturar a janela de contexto da sessão principal, scripts/build-handoff.ts invoca um modelo multimodal de código via OpenRouter. A comparação abaixo estima o custo dessa segunda opção usando tarifas oficiais listadas no OpenRouter em dezembro de 2026  
5  
.  
![][image4]  
Os números indicam que o custo da análise de código é secundário frente à geração visual: em um app de 15 telas (assumindo 70% de aprovação, ou 11 telas), gerar 45 imagens 2K custa \~US\$ 2,40, enquanto produzir os handoffs estruturados via google/gemini-4-neon — modelo voltado a engenharia de repositório e builds web no OpenRouter e destacado em análises de mercado como a da Teamday para codificação baseada em screenshots, com janela de 1,05M tokens — custa cerca de US\$ 0,88 (\~US\$ 0,08 por tela), ou US\$ 0,59 com anthropic/claude-sonnet-5.5 (\~US\$ 0,05 por tela)  
5  
. Como observam análises práticas de custo por artefato aceito no OpenRouter, tentar economizar centavos com modelos frágeis que alucinam caminhos de import ou omitem componentes gera retrabalho bem mais caro do que usar Gemini 4 Neon ou Claude Sonnet 5.5 como padrão por tela e reservar Claude Opus 5.5 ou GPT-6.3 Astra para consolidar DESIGN\_DELTA.md ou telas com componentes altamente compartilhados  
97  
.

## **7\. Roadmap Técnico Completo de Implementação e Critérios de Validação**

A implementação deve avançar em cinco fases incrementais, garantindo que cada módulo seja validável de forma isolada antes do acoplamento final. Durante todo o desenvolvimento, os scripts devem suportar a flag \--mock (gerando placeholders PNG/WebP locais com latência simulada) para testar captura, galeria, blindagem de segurança e geração de pastas de handoff sem consumir créditos reais no OpenRouter.

| Fase | Escopo e Entregáveis Técnicos | Dependências | Critério de Aceite (Quality Gate) | Principal Risco e Mitigação |
| :---- | :---- | :---- | :---- | :---- |
| **Fase 0** | **Fundação & Descoberta**: Scaffold em .agents/skills/ui-redesign-studio/, SKILL.md inicial com disable-model-invocation: true, script check-env.ts (GET /api/v1/key \+ GET /api/v1/images/models/google/gemini-nano-banana-3/endpoints) e validação com skills-ref validate 1 | Node.js 24/26 LTS; OPENROUTER\_API\_KEY | Validador oficial conclui sem erros; script lista parâmetros suportados e saldo em \< 2s | Mudança de slug ou campos aceitos no NB3 → Descoberta dinâmica em tempo de execução em vez de flags fixas 22 |
| **Fase 1** | **Cliente OpenRouter & Engine 3-Eixos**: scripts/generate-variants.ts com normalização sharp (WebP q=90 \<= 2048 px), alinhamento de aspect\_ratio (padding/crop), pool concorrente C=5, detecção de *magic bytes* JPEG/PNG, backoff exponencial para 429/502, respeito a Retry-After para openrouter\_in\_flight\_budget, checkpoint por imagem em disco \+ references/PROMPTING-NB3.md 7 | Fase 0; pacote sharp | Gera 3 variantes distintas em 2K para 3 telas piloto sem erros 400/413; interromper com Ctrl+C e relançar retoma apenas variantes pendentes | Variantes quase idênticas ou rejeição n \> 1 → 3 chamadas separadas pelos eixos A/B/C e remoção estrita de seed/temperature 7 |
| **Fase 2** | **Descoberta AST & Captura Multi-Plataforma**: scripts/discover-screens.ts (ts-morph mapeando rotas, entryFile, componentFiles, styleFiles e tokens), scripts/capture-web.ts (Playwright com storageState, animations: 'disabled', máscara PII *fail-closed*, fatiamento abaixo de 16.384 px e snapshot A11y), scripts/capture-mobile.ts (Maestro YAML \+ status bar congelada) e modo manual (./screens-input/) 15 | Fase 0; Playwright e/ou Maestro CLI | Em um app Next.js ou React real, gera manifest.json completo, prints zero-distorção (1440×810 / 396×704) e zero vazamento de PII em auditoria visual | Vazamento de PII ou cookies de sessão → storageState no .gitignore, máscara obrigatória .pii/\[data-sensitive\] e abortar captura se seletor falhar 17 |
| **Fase 3** | **Galeria Local HITL Blindada & Consistência por Âncora**: scripts/review-server.ts (node:http zero-deps, 127.0.0.1:0, token CSRF 256 bits, validação Host/Origin/Content-Type, modo \--detach com PID e modo \--static), assets/gallery.html (página por tela, 4 modos de comparação, aprovar/cancelar, notas, atalhos, regeneração avulsa) e fluxo Onda 1 → Onda 2 (Âncora de Estilo) 14 | Fases 1 e 2 | Testes em node:test confirmam HTTP 403 contra CSRF text/plain e DNS rebinding; curadoria de 5 telas grava decisions.json atomicamente e encerra o daemon sem processos órfãos | Timeout de 10 min do Bash derrubando a galeria → Processo daemonizado desacoplado \+ pausa limpa de turno do agente 12 |
| **Fase 4** | **Compilador de Handoff & Evals da Skill**: scripts/build-handoff.ts \+ references/HANDOFF-SCHEMA.md montando redesign-handoff/ (INDEX.md, DESIGN\_DELTA.md, subpasta por tela aprovada com reference.png, before.png, INSTRUCTIONS.md, code-changes.json e navigation.spec.ts), suporte a modo nativo do host ou OpenRouter (Gemini 4 Neon) e suite de 20 queries de gatilho (60/40 treino/teste) 35 | Fases 2 e 3 | Sessão limpa de um agente de código executa as mudanças usando apenas a pasta gerada sem alucinar caminhos de arquivos; meta sugerida de ≥90% de acurácia nos testes de gatilho sem falsos positivos em *near-misses* | Alucinação de caminhos ou valores CSS arbitrários → Diff ancorado exclusivamente nos arquivos do manifest.json \+ consolidação prévia em DESIGN\_DELTA.md 38 |

### **Protocolo de Validação Antes da Adoção em Equipe**

Tratar a skill como software versionável exige testar tanto os scripts determinísticos quanto a camada de instruções em linguagem natural  
30  
:

1. **Suite automatizada em** node:test **nativo (sem gasto de API)**: Verificar quatro invariantes em CI local — (a) review-server.ts responde 403 para Origin externo, Host não-loopback, Content-Type: text/plain ou ausência de X-Session-Token; (b) tentativas de *path traversal* na rota de imagens retornam 403/404; (c) o normalizador sharp converte prints 393×852 e PNGs de 10 MB em WebP \<= 2048 px com payload Base64 inferior a 2 MB; e (d) respostas simuladas 402 (openrouter\_in\_flight\_budget), 429 e 502 aplicam Retry-After/backoff mantendo o checkpoint em disco íntegro  
2. 4  
3. .  
4. **Validação do padrão e portabilidade entre agentes**: Rodar skills-ref validate ./ui-redesign-studio para validar nomes, limites de caracteres e estrutura, e verificar a descoberta real em ao menos dois clientes distintos (por exemplo, Claude Code via symlink .claude/skills/ e Cursor via .agents/skills/), confirmando que disable-model-invocation: true impede disparos involuntários  
5. 25  
6. .  
7. **Avaliação de gatilho (*Trigger Eval Set*)**: Mesmo com invocação manual recomendada para proteger créditos, validar a clareza da description com 20 prompts realistas — 10 casos positivos (como *"exporta as telas do app, cria 3 opções visuais de cada e gera a documentação só das aprovadas"*) e 10 *near-misses* negativos (como *"troca a cor do botão de login para azul"* ou *"cria um ícone PNG transparente para o menu"*) — divididos em 60% para refinamento e 40% para teste cego contra overfitting  
8. 35  
9. .  
10. **Teste de fechamento de ciclo (*Closed-Loop Handoff*)**: Selecionar uma tela aprovada de um app piloto, abrir uma sessão completamente nova de um agente de código sem acesso ao histórico da exploração visual, apontá-lo apenas para redesign-handoff/screens/01-\<tela\>/ e DESIGN\_DELTA.md, e verificar se o agente encontra os arquivos corretos, implementa o redesign, passa no build (tsc \--noEmit / next build) e reproduz a navegação com navigation.spec.ts. Qualquer dúvida sobre onde está o componente ou como autenticar para abrir a tela sinaliza lacuna no manifest.json ou no template de INSTRUCTIONS.md.

### **Matriz Consolidada de Riscos Operacionais e Mitigações**

| Risco Técnico | Probabilidade / Impacto | Mitigação Arquitetural no Projeto |
| :---- | :---- | :---- |
| Erro 400 por parâmetros não suportados no google/gemini-nano-banana-3 8 | Alta / Médio | Proibir envio de seed/temperature/n \> 1; validar parâmetros suportados via endpoint de descoberta pré-voo 7 |
| Estouro de orçamento em aplicativos com muitas telas | Média / Alto | Exibir estimativa de custo e pedir confirmação explícita antes do lote \+ flag \--max-budget-usd \+ pré-checagem GET /api/v1/key 11 |
| Inconsistência estilística entre telas do mesmo app | Alta / Alto | Fluxo em Duas Ondas usando 1ª tela aprovada como input\_references\[1\] restrita a estilo \+ DESIGN\_DELTA.md 37 |
| Truncamento de páginas longas e rejeição HTTP 413 67 | Alta / Médio | Fatiar páginas longas muito abaixo do limite de 16.384 px do Chromium \+ normalizar referências via sharp para WebP q=90 \<= 2048 px 11 |
| Exposição de PII ou credenciais em screenshots enviados à nuvem 17 | Média / Crítico | Máscara Playwright *fail-closed*, dados sintéticos, provider.data\_collection: "deny" e storageState fora do Git 17 |
| Encerramento prematuro da galeria por timeout do Bash 12 | Alta / Alto | Servidor local daemonizado com PID e auto-save atômico em decisions.json \+ modo \--static HTML 35 |
| Mudança de disponibilidade ou regressão de qualidade no Nano Banana 3 (recém-lançado em dez/2026) 18 | Média / Médio | Cliente agnóstico ao slug via \--model, permitindo troca em 1 linha para google/gemini-nano-banana-2.1 ou openai/gpt-image-2.5-sunburst 20 |

Estruturada dessa forma, a skill deixa de ser um wrapper pontual de geração de imagens e passa a funcionar como um fluxo completo de engenharia visual — combinando captura rastreável ao código, geração paralela controlada no Nano Banana 3, curadoria humana rápida e segura fora do chat e pacotes finais de handoff diretamente executáveis pela equipe ou por outros agentes de codificação.

#### **Referências citadas**

1. Specification \- Agent Skills, [https\://agentskills.io/specification](https://agentskills.io/specification)  
2. Agent Skills: The Open SKILL.md Standard Explained \- AIagentsLab, [https\://www\.aiagentslab.com/blog/agent-skills-open-standard](https://www.aiagentslab.com/blog/agent-skills-open-standard)  
3. [https\://nyosegawa.com/en/posts/skill-with-app/](https://nyosegawa.com/en/posts/skill-with-app/)  
4. Node.js 2026 New Features: What's Real vs Marketing \| Blog, [https\://wise-hustlers.com/blog/nodejs-2026-whats-actually-new](https://wise-hustlers.com/blog/nodejs-2026-whats-actually-new)  
5. Nano Banana 3 \- Preços da API de geração de imagens \- OpenRouter, [https\://openrouter.ai/pt-BR/google/gemini-nano-banana-3](https://openrouter.ai/pt-BR/google/gemini-nano-banana-3)  
6. Batch API Quickstart \- OpenRouter, [https\://openrouter.ai/docs/batch-quickstart](https://openrouter.ai/docs/batch-quickstart)  
7. [https\://openrouter.ai/google/gemini-nano-banana-3/llms.txt](https://openrouter.ai/google/gemini-nano-banana-3/llms.txt)  
8. Gemini Nano Banana 3 \- Google Cloud Console, [https\://console.cloud.google.com/agent-platform/publishers/google/model-garden/gemini-nano-banana-3](https://console.cloud.google.com/agent-platform/publishers/google/model-garden/gemini-nano-banana-3)  
9. Gemini Nano Banana 3 \- Google AI Studio, [https\://aistudio.google.com/docs/models/gemini-nano-banana-3](https://aistudio.google.com/docs/models/gemini-nano-banana-3)  
10. Nano Banana 3 vs Nano Banana 2.1: What the SDK Actually Adds, [https\://www\.orcarouter.ai/blog/nano-banana-3-vs-nano-banana-2-1](https://www.orcarouter.ai/blog/nano-banana-3-vs-nano-banana-2-1)  
11. unknown\_url  
12. Claude Fable 5.2 System Prompt used in Anthropic's Claude Cli, [https\://www\.francia24.com/claude-fable-5-2-system-prompt-used-in-anthropics-claude-cli/](https://www.francia24.com/claude-fable-5-2-system-prompt-used-in-anthropics-claude-cli/)  
13. Claude Code CLI: The Definitive Technical Reference \| Introl Blog, [https\://introl.com/blog/claude-code-cli-comprehensive-guide-2025](https://introl.com/blog/claude-code-cli-comprehensive-guide-2025)  
14. skill-creator eval viewer: script-context injection in embedded JSON, [https\://github.com/anthropics/skills/issues/1982](https://github.com/anthropics/skills/issues/1982)  
15. ashlrai/morphkit: Semantic AI agent that converts TypeScript/React, [https\://github.com/ashlrai/morphkit](https://github.com/ashlrai/morphkit)  
16. Cartograph: Map Dependencies \- NextWork, [https\://nextwork.ai/projects/ffa9556b-f160-4719-b779-f345452a34df](https://nextwork.ai/projects/ffa9556b-f160-4719-b779-f345452a34df)  
17. Screenshots & DOM Artefacts in Agent Traces \- Agentic AI Wiki, [https\://menuagentic.com/operations/evaluation-and-observability/screenshot-and-dom-artifacts/](https://menuagentic.com/operations/evaluation-and-observability/screenshot-and-dom-artifacts/)  
18. Nano Banana 3: está no app Gemini, não na documentação do, [https\://www\.orcarouter.ai/pt/blog/nano-banana-3-gemini-app-rollout](https://www.orcarouter.ai/pt/blog/nano-banana-3-gemini-app-rollout)  
19. Nano Banana 3 Turns Rendering Into an Editing Loop \- OrcaRouter, [https\://www\.orcarouter.ai/blog/nano-banana-3-editing-workflow](https://www.orcarouter.ai/blog/nano-banana-3-editing-workflow)  
20. Nano Banana API: Edit Images with Gemini in Code \- OpenRouter, [https\://openrouter.ai/blog/tutorials/nano-banana/](https://openrouter.ai/blog/tutorials/nano-banana/)  
21. README.md \- hex/claude-image-generation \- GitHub, [https\://github.com/hex/claude-image-generation/blob/main/README.md](https://github.com/hex/claude-image-generation/blob/main/README.md)  
22. [https\://openrouter.ai/skills/openrouter-images](https://openrouter.ai/skills/openrouter-images)  
23. Running Claude Code Autonomously Overnight — What Breaks and, [https\://medium.com/@evekhm/running-claude-code-autonomously-overnight-what-breaks-and-how-to-fix-it-3bee3bd958b5](https://medium.com/@evekhm/running-claude-code-autonomously-overnight-what-breaks-and-how-to-fix-it-3bee3bd958b5)  
24. Agent Skills Overview \- Agent Skills, [https\://agentskills.io/home](https://agentskills.io/home)  
25. Agent Skills: How One Folder Works Across AI Tools \- Omid Saffari, [https\://omidsaffari.com/blog/agent-skills](https://omidsaffari.com/blog/agent-skills)  
26. SKILL.md: How to Write Agent Skills, With Examples (2026) \- TypeFire, [https\://typefire.app/blog/skill-md-agent-skills](https://typefire.app/blog/skill-md-agent-skills)  
27. Claude Code Skills: How to Create Your Own (with Examples), [https\://www\.webdevdrops.com/claude-code-skills](https://www.webdevdrops.com/claude-code-skills)  
28. Bun vs Node.js: Performance, Features & Migration 2026 \- Strapi, [https\://strapi.io/blog/bun-vs-nodejs-performance-comparison-guide](https://strapi.io/blog/bun-vs-nodejs-performance-comparison-guide)  
29. Node.js Development Trends in 2026: What's Actually Changing, [https\://solguruz.com/blog/nodejs-development-trends/](https://solguruz.com/blog/nodejs-development-trends/)  
30. Porting Anthropic's Skill Creator from Python to TypeScript, [https\://dev.to/aiwithanton/porting-anthropics-skill-creator-from-python-to-typescript-57l8](https://dev.to/aiwithanton/porting-anthropics-skill-creator-from-python-to-typescript-57l8)  
31. Playwright Screenshot Guide: Full Page and Element \- ScrapeGraphAI, [https\://scrapegraphai.com/blog/playwright-screenshot](https://scrapegraphai.com/blog/playwright-screenshot)  
32. How to Create App Store Screenshots for Flutter Apps, [https\://appscreenmagic.com/guides/flutter-app-store-screenshots](https://appscreenmagic.com/guides/flutter-app-store-screenshots)  
33. React Native screenshots: what automation handles, [https\://appscreendesign.com/blog/react-native-app-store-screenshots/](https://appscreendesign.com/blog/react-native-app-store-screenshots/)  
34. API Credit & Rate Limits \- Handle 402 and 429 Errors \- OpenRouter, [https\://openrouter.ai/docs/api\_reference/limits](https://openrouter.ai/docs/api_reference/limits)  
35. Skill Creator \- anthropics/claude-plugins-official \- GitHub, [https\://github.com/anthropics/claude-plugins-official/blob/main/plugins/skill-creator/skills/skill-creator/SKILL.md](https://github.com/anthropics/claude-plugins-official/blob/main/plugins/skill-creator/skills/skill-creator/SKILL.md)  
36. New Project Megathread \- Week of 24 Sep 2026 : r/selfhosted \- Reddit, [https\://www\.reddit.com/r/selfhosted/comments/1wpezgu/new\_project\_megathread\_week\_of\_24\_sep\_2026/](https://www.reddit.com/r/selfhosted/comments/1wpezgu/new_project_megathread_week_of_24_sep_2026/)  
37. The ultimate Nano Banana prompting guide \| Google Cloud Blog, [https\://cloud.google.com/blog/products/ai-machine-learning/ultimate-prompting-guide-for-nano-banana](https://cloud.google.com/blog/products/ai-machine-learning/ultimate-prompting-guide-for-nano-banana)  
38. What Is DESIGN.md? Google's Design File for AI Agents \- UI Things, [https\://uithings.com/design-md](https://uithings.com/design-md)  
39. GitHub \- hex/claude-image-generation: Claude Code plugin for, [https\://github.com/hex/claude-image-generation](https://github.com/hex/claude-image-generation)  
40. UDN Search, [http\://udn.realityripple.com/search?q=table](http://udn.realityripple.com/search?q=table)  
41. How to Install Agent Skills: Claude, Cursor, Codex & More \| AgentVolt, [https\://www\.agentvolt.ai/blog/how-to-install-agent-skills](https://www.agentvolt.ai/blog/how-to-install-agent-skills)  
42. Agent Skills by Platform — Claude Code, Copilot, Cursor & More, [https\://agentskills.my/platforms/](https://agentskills.my/platforms/)  
43. API e modelos de Google \| OpenRouter, [https\://openrouter.ai/pt-BR/google](https://openrouter.ai/pt-BR/google)  
44. Nano Banana \| Google AI Studio, [https\://aistudio.google.com/models/nano-banana](https://aistudio.google.com/models/nano-banana)  
45. Nano Banana 3 brings precise creative control to your images, [https\://blog.google/innovation-and-ai/models-and-research/gemini-models/nano-banana-3/](https://blog.google/innovation-and-ai/models-and-research/gemini-models/nano-banana-3/)  
46. Nano Banana 3 Prompts: 10 Tested Examples and How to Use It \- Fliki, [https\://fliki.ai/blog/nano-banana-3-prompts](https://fliki.ai/blog/nano-banana-3-prompts)  
47. Create a chat completion \- OpenRouter \| Documentation, [https\://openrouter.ai/docs/api/api-reference/chat/create-a-chat-completion](https://openrouter.ai/docs/api/api-reference/chat/create-a-chat-completion)  
48. Images \- OpenRouter \| Documentation, [https\://openrouter.ai/docs/client-sdks/python/sdks/images/README](https://openrouter.ai/docs/client-sdks/python/sdks/images/README)  
49. Create an image generation job \- OpenRouter \| Documentation, [https\://openrouter.ai/docs/api/api-reference/images/create-an-image-generation-job](https://openrouter.ai/docs/api/api-reference/images/create-an-image-generation-job)  
50. Nano Banana 3 API: \$0.025 per image at 1K, [https\://docs.laozhang.ai/en/api-capabilities/nano-banana-3-image](https://docs.laozhang.ai/en/api-capabilities/nano-banana-3-image)  
51. AI Image Generation API \- OpenRouter Documentation, [https\://openrouter.ai/docs/guides/overview/multimodal/image-generation](https://openrouter.ai/docs/guides/overview/multimodal/image-generation)  
52. Models \| Convex Developer Hub, [https\://docs.convex.dev/ai-gateway/models](https://docs.convex.dev/ai-gateway/models)  
53. Google: Nano Banana 3 \| OpenOCR, [https\://open-ocr.com/engines/openrouter-google-gemini-nano-banana-3](https://open-ocr.com/engines/openrouter-google-gemini-nano-banana-3)  
54. Nano Banana 3 API: Pricing & Code Examples \| Flux1 AI, [https\://flux1.ai/api/docs/image-models/nano-banana-3](https://flux1.ai/api/docs/image-models/nano-banana-3)  
55. Devs guide to Nano Banana 3 \| Google Cloud Blog, [https\://cloud.google.com/blog/topics/developers-practitioners/devs-guide-to-nano-banana-3](https://cloud.google.com/blog/topics/developers-practitioners/devs-guide-to-nano-banana-3)  
56. Generate images with Gemini \- Google Cloud Documentation, [https\://docs.cloud.google.com/gemini/platform/models/capabilities/image-generation](https://docs.cloud.google.com/gemini/platform/models/capabilities/image-generation)  
57. Please fix the Nano Banana 3 bug and errors so I can create an, [https\://discuss.ai.google.dev/t/please-fix-the-nano-banana-3-bug-and-errors-so-i-can-create-an-image-and-please-fix-the-entire-gemini-app/211678](https://discuss.ai.google.dev/t/please-fix-the-nano-banana-3-bug-and-errors-so-i-can-create-an-image-and-please-fix-the-entire-gemini-app/211678)  
58. Interactive TypeScript Schema Visualizer for Next.js \| Build with Matija, [https\://www\.buildwithmatija.com/blog/typescript-schema-visualizer-nextjs](https://www.buildwithmatija.com/blog/typescript-schema-visualizer-nextjs)  
59. @raymondchins/agentmap \- npm, [https\://www\.npmjs.com/package/@raymondchins/agentmap](https://www.npmjs.com/package/@raymondchins/agentmap)  
60. GitHub \- haydenschmitty/floorplan: See how your app actually fits, [https\://github.com/haydenschmitty/floorplan](https://github.com/haydenschmitty/floorplan)  
61. How AI Code Generators Create Circular Imports in Next.js (and, [https\://www\.critique.sh/blog/nextjs-circular-imports-ai-code-generators](https://www.critique.sh/blog/nextjs-circular-imports-ai-code-generators)  
62. Avoid Cross Module Dependencies with Dependency Cruiser, [https\://dev.to/jacobandrewsky/avoid-cross-module-dependencies-with-dependency-cruiser-3b0b](https://dev.to/jacobandrewsky/avoid-cross-module-dependencies-with-dependency-cruiser-3b0b)  
63. GitHub \- aidenybai/react-grab: Copy any UI element for your agent, [https\://github.com/aidenybai/react-grab](https://github.com/aidenybai/react-grab)  
64. Stitch Design System Skill: CSS Tokens and Tailwind v4 \- UiChemy, [https\://uichemy.com/design-skills/stitch-design-system/](https://uichemy.com/design-skills/stitch-design-system/)  
65. design-md-writer \| AgentArea Skills, [https\://agentarea.ai/skills/anilcancakir-claude-code-opencode-ac-skills-design-md-writer/](https://agentarea.ai/skills/anilcancakir-claude-code-opencode-ac-skills-design-md-writer/)  
66. Design System (Grade A) \- Claude Skill \- Skills Directory, [https\://www\.skillsdirectory.com/skills/dailybothq-design-system-deepworkplan-website](https://www.skillsdirectory.com/skills/dailybothq-design-system-deepworkplan-website)  
67. Playwright Full Page Screenshot: Complete Guide (2026), [https\://www\.screenshotapi.net/blog/how-do-you-take-a-full-page-screenshot-in-playwright](https://www.screenshotapi.net/blog/how-do-you-take-a-full-page-screenshot-in-playwright)  
68. Playwright Screenshots and Video Capture Guide, [https\://app.thetestingacademy.com/blog/playwright-screenshots-video](https://app.thetestingacademy.com/blog/playwright-screenshots-video)  
69. Playwright Screenshot Guide: Full Page, Element & Visual Diffs, [https\://www\.screensnap.pro/blog/playwright-screenshot-guide](https://www.screensnap.pro/blog/playwright-screenshot-guide)  
70. how-to-take-full-page-screenshots-playwright.md \- GitHub, [https\://github.com/oss-invisible/playwright/blob/main/docs/how-to-take-full-page-screenshots-playwright.md](https://github.com/oss-invisible/playwright/blob/main/docs/how-to-take-full-page-screenshots-playwright.md)  
71. How Playwright Tests Leak Data (and How to Stop It) \- Currents.dev, [https\://currents.dev/posts/playwright-avoid-data-leak](https://currents.dev/posts/playwright-avoid-data-leak)  
72. visual-testing-mobile-react-native \- Agent Skills Library, [https\://skills.rest/skill/visual-testing-mobile-react-native](https://skills.rest/skill/visual-testing-mobile-react-native)  
73. Testing with Storybook \- or 'react-native' \- GitHub Pages, [https\://storybookjs.github.io/react-native/docs/intro/testing/](https://storybookjs.github.io/react-native/docs/intro/testing/)  
74. Data Masking: Techniques, Types, and Best Practices \- TestMu AI, [https\://www\.testmuai.com/learning-hub/data-masking/](https://www.testmuai.com/learning-hub/data-masking/)  
75. Flutter App Testing: The Complete 2026 Guide \- Medium, [https\://ankitsinha7355.medium.com/flutter-app-testing-the-complete-2026-guide-1b2d98deefe9](https://ankitsinha7355.medium.com/flutter-app-testing-the-complete-2026-guide-1b2d98deefe9)  
76. MOAT membership \| Command Code, [https\://commandcode.ai/docs/moat](https://commandcode.ai/docs/moat)  
77. Gemini Nano Banana 3 API: Run Online \| inference.sh, [https\://inference.sh/apps/google/gemini-nano-banana-3](https://inference.sh/apps/google/gemini-nano-banana-3)  
78. Multimodal Decisions: Images, Audio, and Video in the Decisions API, [https\://openrouter.ai/docs/guides/community/multimodal-decisions](https://openrouter.ai/docs/guides/community/multimodal-decisions)  
79. Generate an image \- OpenRouter \| Documentation, [https\://openrouter.ai/docs/api/api-reference/images/generate-an-image](https://openrouter.ai/docs/api/api-reference/images/generate-an-image)  
80. Image Resize & Convert Tools (Tanod) MCP server \| AI-Powered, [https\://ai-powered.com/mcp/image-resize-and-convert-tools-tanod](https://ai-powered.com/mcp/image-resize-and-convert-tools-tanod)  
81. Nano Banana 3: AI Image Generation, Editing and Layers in ComfyUI, [https\://docs.comfy.org/tutorials/partner-nodes/google/nano-banana-3](https://docs.comfy.org/tutorials/partner-nodes/google/nano-banana-3)  
82. What skill-creator Teaches Us About Skill Design, and How to Build, [https\://nyosegawa.com/en/posts/skill-creator-and-orchestration-skill/](https://nyosegawa.com/en/posts/skill-creator-and-orchestration-skill/)  
83. Creating and Improving Skills with the Skill Create Skill, [https\://azukiazusa.dev/en/blog/skill-create-skill-creation-and-improvement](https://azukiazusa.dev/en/blog/skill-create-skill-creation-and-improvement)  
84. Agentic UI with MCP Apps: Tool Results as Interactive Widgets, [https\://www\.angulararchitects.io/en/blog/agentic-ui-with-mcp-apps-tool-results-as-interactive-widgets/](https://www.angulararchitects.io/en/blog/agentic-ui-with-mcp-apps-tool-results-as-interactive-widgets/)  
85. MCP Apps Integration Guide \- Tencent Cloud, [https\://intl.cloud.tencent.com/document/product/1316/84439](https://intl.cloud.tencent.com/document/product/1316/84439)  
86. Supporting Claude's November 2026 Latest Release \- note, [https\://note.com/wayne\_chang/n/nb06abd7ecf6e?hl=en](https://note.com/wayne_chang/n/nb06abd7ecf6e?hl=en)  
87. Claude Code plugin aligned with the SDK \- Alfred Dev, [https\://alfred-dev.com/en/](https://alfred-dev.com/en/)  
88. Opencode Bash Background Process Survival (Grade A) \- Claude Skill, [https\://www\.skillsdirectory.com/skills/ericmjl-opencode-bash-background-process-survival](https://www.skillsdirectory.com/skills/ericmjl-opencode-bash-background-process-survival)  
89. context-mode \- NPM, [https\://www\.npmjs.com/package/context-mode](https://www.npmjs.com/package/context-mode)  
90. Skill Creator Skill \| coding.kitty, [https\://thecodingkitty.com/resources/ai-agents/skills/skill-creator](https://thecodingkitty.com/resources/ai-agents/skills/skill-creator)  
91. Skill Creator v5.0 — Complete source \- GitHub Gist, [https\://gist.github.com/jeremylongshore/a99ab0e370347c432a36b2c247e1275a](https://gist.github.com/jeremylongshore/a99ab0e370347c432a36b2c247e1275a)  
92. A curated list of awesome CSS frameworks, libraries and software., [https\://github.com/uhub/awesome-css](https://github.com/uhub/awesome-css)  
93. Figma2Code: Automating Multimodal Design to Code in the Wild, [https\://arxiv.org/html/2604.13648v1](https://arxiv.org/html/2604.13648v1)  
94. UI Code Generation from Screenshots \| PDF \| Html Element \- Scribd, [https\://www\.scribd.com/document/889493942/2406-16386v2](https://www.scribd.com/document/889493942/2406-16386v2)  
95. DESIGN.md: give coding agents your visual identity \- Cola Skill, [https\://colaos.ai/skills/ink/](https://colaos.ai/skills/ink/)  
96. Run Cursor, Claude Code, Codex, and Gemini in one window, [https\://www\.productmap.io/blog/agentic-product-management-cursor-codex-gemini](https://www.productmap.io/blog/agentic-product-management-cursor-codex-gemini)  
97. Compare AI Models: Pricing, Context & Benchmarks \| OpenRouter, [https\://openrouter.ai/models](https://openrouter.ai/models)  
98. OpenRouter Top Models (Nov 2026): Rankings & Prices \- Teamday, [https\://www\.teamday.ai/blog/top-ai-models-openrouter-2026](https://www.teamday.ai/blog/top-ai-models-openrouter-2026)  
99. Gemini 4 Carbon \- API Pricing & Benchmarks \| OpenRouter, [https\://openrouter.ai/google/gemini-4-carbon](https://openrouter.ai/google/gemini-4-carbon)  
100. Porting Anthropic's Skill Creator from Python to TypeScript, [https\://www\.anton.qa/blog/posts/porting-anthropic-s-skill-creator-from-python-to-typescript](https://www.anton.qa/blog/posts/porting-anthropic-s-skill-creator-from-python-to-typescript)  
101. Modelos de geração de imagens \- OpenRouter, [https\://openrouter.ai/pt-BR/collections/image-models](https://openrouter.ai/pt-BR/collections/image-models)




