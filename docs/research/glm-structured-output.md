# GLM 5.3 Flash: JSON estruturado e Command Code

Data: 2026-12-02. Pesquisa de fontes primárias, sem chamadas ao modelo nem alteração de código. Documentação consultada é a disponível nesta data; não está necessariamente fixada na versão 1.88.2 do CLI usada no benchmark.

## Conclusão aplicada

O resultado local de 13/21 via Command Code não demonstra incapacidade geral do GLM de respeitar JSON Schema. A comparação mudou simultaneamente modelo, harness e mecanismo de saída: Luna recebeu schema imposto; GLM recebeu o contrato no prompt. As fontes distinguem JSON sintaticamente válido, conformidade ao schema e correção das relações de negócio.

No material público consultado, não foi confirmado um parâmetro do CLI Command Code que imponha JSON Schema ao `finalText`. A documentação do Provider API confirma interfaces compatíveis, mas não uma garantia específica de `response_format: json_schema` para o GLM 5.3 Flash nessa rota. A alternativa via API merece um teste controlado futuro; não deve ser apresentada como correção já comprovada para este benchmark.

## Evidência por camada

### 1. CLI Command Code: JSON do transporte

`--output-format json` produz NDJSON com eventos e um resultado final contendo `finalText`, que continua sendo o texto da resposta. Isso confirma que a flag estrutura o envelope da execução. A referência pública do CLI não lista uma flag de JSON Schema. A execução headless admite ferramentas e múltiplos turnos; atingir `--max-turns` devolve resposta parcial e código 8. Portanto, a falha local com `--max-turns 1` deve ser classificada separadamente das falhas de contrato do modelo. Fontes: [Headless Mode](https://commandcode.ai/docs/headless), [CLI Reference](https://commandcode.ai/docs/reference/cli).

### 2. Provider API Command Code: rota possível, garantia ainda incerta

A URL correta é `/docs/provider` (a URL `/docs/provider-api` redireciona). A página documenta `/provider/v1/chat/completions`, `/responses` e `/messages`, formatos OpenAI/Anthropic e consulta de `supported_endpoints` no catálogo. GLM 5.3 Flash também pode usar `/messages`. Não encontrei nessa página uma matriz de suporte a `response_format`, `json_schema` ou garantia de schema estrito por modelo. Compatibilidade de formato de endpoint não basta para inferir essa capacidade. Fonte: [Provider API](https://commandcode.ai/docs/provider).

### 3. Command Code reconhece erros de forma em ferramentas GLM

A explicação técnica do fornecedor inclui a família GLM entre modelos que enviam `null` em campo opcional. O harness valida primeiro, tenta reparos apenas nos caminhos apontados pelo validador e revalida; se falhar, devolve mensagem de erro legível ao modelo para nova tentativa. O texto distingue erros de forma de invariantes relacionais. Isso sustenta o padrão de validação e reparo, mas trata argumentos de ferramentas: não comprova reparo automático de JSON dentro de `finalText`, nem autoriza converter decisões ou relações de negócio arbitrariamente. Fonte: [Tool Call Repairs](https://commandcode.ai/docs/harness-engineering/tool-call-repairs).

### 4. LiteLLM: o relato antigo foi superado por implementação nova

Em agosto, o autor da issue #37720 relatou descarte de `response_format` pelo adapter `zai` e resultados sem aderência ao schema no endpoint Coding Plan, inclusive GLM 5.3. Relatou sucesso com ferramentas forçadas em GLM 5.3/5 Turbo; não era um teste do Flash via Command Code. Fonte: [issue #37720](https://github.com/BerriAI/litellm/issues/37720).

A PR de ferramentas forçadas #37797 **não foi a solução incorporada**: o mantenedor a encerrou em 30/10 como substituída pela #48335. Fonte: [PR #37797](https://github.com/BerriAI/litellm/pull/37797).

A #48335 foi incorporada em 30/10/2026. Ela aceita `response_format`, marca GLM 5.3 e 5.3 Flash como suporte nativo e encaminha `json_schema` sem conversão nesses modelos; nos demais usa JSON mode e schema no prompt. O diff confirma a separação, e a descrição contém transcrições de testes ao vivo com GLM 5.3. Isso comprova a mudança no adapter; não prova que todo provedor do Flash, nem Command Code 1.88.2, aplique a mesma restrição. Não foi determinada aqui a primeira release distribuída contendo a mudança. Fonte: [PR #48335 e diff](https://github.com/BerriAI/litellm/pull/48335).

### 5. Documentação Z.AI ainda ensina outro caminho

A documentação de structured output exemplifica `response_format: {type: json_object}`, requisitos no prompt e validação externa com `jsonschema`. Recomenda validação em camadas — schema e regras de negócio —, schema simplificado como fallback, descrições e exemplos claros. Ela não oferece nessa página uma confirmação específica de `json_schema` para 5.3 Flash. Existe divergência documental em relação à implementação recente do LiteLLM; não é justificável concluir universalmente que GLM suporta ou rejeita schema nativo sem fixar versão, endpoint e provedor. Fonte: [Z.AI Structured Output](https://docs.z.ai/guides/capabilities/struct-output).

## Próximo experimento recomendado (inferência)

1. Separar erro de transporte/limite de turnos, erro de schema e erro semântico na pontuação.
2. Validar a saída e as relações de negócio antes de aceitar o resultado; registrar cada falha.
3. Comparar a mesma amostra com schema no prompt, normalização limitada e schema enviado pela API somente quando o suporte da rota for confirmado.
4. Manter os resultados brutos e medir acurácia, reparos e custo separadamente.

Segundo o replay offline informado nesta sessão (`eval-results/research-null-normalization.json`), trocar apenas `decision: null` por `""` quando `action != decision`, preservando IDs e relações, recuperou três casos: 13/21 para 16/21 (76,2%). É uma **simulação de normalização**, não nova avaliação do modelo e não correção implementada. O caso `new_independent` com `relatedDemandId` preenchido e os erros semânticos exigem validação ou nova decisão; não são resolvidos por uma coerção de tipo.
