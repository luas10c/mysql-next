# Plano de Implementação Avançado & Levantamento Técnico de Refatoração
> **Projeto:** `mysql-next` (`node-mysql`)  
> **Target:** Node.js 22 e 24+ | **Arquitetura:** Modular em Camadas (Inspirada em Clientes DB Modernos) | **Perfil:** High-Performance DB Driver (Zero/Low-Alloc)

---

## 1. Visão Geral e Objetivos do Refactoring

Transformar a biblioteca `mysql-next` em um driver MySQL de **classe sênior enterprise**, focado em **máximo throughput (ops/sec)**, **latência sub-milisegunda**, **zero alocação redundante de memória no heap (GC Zero-Pressure)** e suporte nativo às engines Node.js 22.x e 24.x.

### Metas de Performance (KPIs)
* **Latência de Query em Pool:** Redução de ~50% no tempo de resposta em conexões reutilizadas (eliminação de `ping` síncrono no borrow).
* **Alocação de Memória:** Redução de até 80% nos objetos temporários por consulta através de *Slab Buffers* e pré-computação de metadados.
* **Complexidade de Filas:** Redução de $O(N)$ para $O(1)$ nas operações do Pool e do Socket Queue.
* **V8 Engine Tuning:** Otimização para *Hidden Classes* de V8 na criação de resultsets.

---

## 2. Estudo Comparativo de Clientes DB Modernos (Benchmarking Arquitetural)

Para projetar a melhor arquitetura possível para o `mysql-next`, analisamos o design interno dos clientes de banco de dados mais velozes e populares da ecossistema Node.js / Deno / Bun:

| Biblioteca | Pontos Fortes de Arquitetura | O que Adotamos no `mysql-next` |
| :--- | :--- | :--- |
| **`postgres` (Porsager)** | Tagged templates nativos `sql\`\``, zero-alloc buffer serialization, fila síncrona de comandos sem EventEmitter no hot-path. | **Slab Allocation (`BufferWriter`)**, **DFA Parser síncrono** e sintaxe **Tagged Template `sql\`\``**. |
| **`mysql2`** | Suporte completo ao MySQL Wire Protocol (Text & Binary Prepared Statements), codificação de tipos detalhada. | **Modelo de descompactação de pacotes binários**, tratamento de `OKPacket`/`ERRPacket` e `ColumnDefinition`. |
| **`deno/mysql` & `bun:sqlite`** | Estruturas de dados enxutas, sem dependências externas, tipagem estrita de cabo a rabo. | **Zero dependências externas de produção**, tipagem unificada em `types.ts` e suporte a Node 22/24+. |

---

## 3. Análise Aprofundada dos Gargalos de Desempenho e Engenharia

### 3.1. Motor de Protocolo Binário (Wire Protocol)
* **Gargalo no Event Stream Parsing:** O parser atual aloca novos buffers via `Buffer.concat()` a cada chunk TCP recebido.
* **Técnica de Engenharia Sênior:**
  - Implementar um `BufferReader` de ponteiro deslizante com janela deslizante de leitura (RingBuffer de 64KB por socket).
  - Trocar o `EventEmitter` por uma máquina de estados finitos (*Deterministic Finite Automaton - DFA*) com chamadas diretas de métodos (`onPacket(payload)`), reduzindo a sobrecarga de context-switch da V8.

### 3.2. Gerenciador de Buffers de Escrita (Slab Allocation)
* **Gargalo em Serialização de Parâmetros:** A codificação de inteiros (*length-encoded int*), strings, datas e buffers de nulos para Prepared Statements aloca múltiplos pequenos `Buffer`s (`Buffer.alloc(1)`, `Buffer.alloc(4)`...) e realiza concatenação posterior (`Buffer.concat`).
* **Técnica de Engenharia Sênior:**
  - Criar um `BufferWriter` baseado em arena (*Slab Buffer* pre-allocated array).
  - O buffer reutilizável de escrita aloca 64KB no início do socket e vai escrevendo números (`writeUInt8`, `writeUInt16LE`, `writeUInt32LE`, `writeBigInt64LE`) diretamente via deslocamento de offsets (`offset += len`), fazendo `socket.write(slab.subarray(0, offset))` em uma única operação TCP flush.

### 3.3. Otimização do Loop Hot-Path de Resultsets
* **Gargalo na Decodificação de Linhas (`decodeTextRow` / `decodeBinaryRow`):**
  - Avaliação redundante de alias (`getColumnKey(col)`) $N \times M$ vezes (onde $N$ = linhas e $M$ = colunas).
  - Criação de objetos sem formato uniforme (*hidden classes*) prejudicando os otimizadores JIT (TurboFan).
* **Técnica de Engenharia Sênior:**
  - **Metadata Compilation:** Ao receber os pacotes `ColumnDefinition`, pré-compilar um array de chaves indexadas `const keys = columns.map(getColumnKey)` e pré-alocar a estrutura dos campos.
  - Usar leitores binários ultra-rápidos com `TextDecoder` estático único por conexão para decodificação UTF-8.

### 3.4. Latência e Concorrência do Pool de Conexões
* **Gargalo de Handshake / Borrow:**
  - `await conn.ping()` síncrono a cada `acquire()`.
  - Filas de conexões ociosas (`_idle`) e de chamadas aguardando (`_waiting`) usam `Array.shift()` ($O(N)$).
* **Técnica de Engenharia Sênior:**
  - **Passive Validation:** Validar conexões via estado da socket (`!socket.destroyed && socket.writable`) e checagem de *idle timeout*.
  - **O(1) RingBuffer FIFO Queue:** Implementar uma classe `FastQueue<T>` baseada em ring buffer estático com capacidade dinâmica ou lista encadeada duplamente apontada.

### 3.5. Cache LRU de Prepared Statements
* **Gargalo no Re-prepare:** Ausência de expiração inteligente e evicção baseada em estatísticas reais de uso.
* **Técnica de Engenharia Sênior:**
  - Implementar uma classe isolada `PreparedStatementCache` com algoritmo LRU de tamanho fixo, garantindo que o reuso de IDs do `COM_STMT_EXECUTE` ocorra com overhead de busca $O(1)$ e evicção de memórias sem leaks no servidor MySQL (`COM_STMT_CLOSE`).

---

## 4. Plano de Modernização Node.js 22 & 24+

| Componente | Implementação Atual | Padrão Moderno (Node 22 / 24+) | Benefício de Performance / DEV |
| :--- | :--- | :--- | :--- |
| **Criptografia Auth** | `createHash('sha256').update().digest()` | `crypto.hash('sha256', buffer)` (Node 21.7+/22+) | Alocação reduzida e execução nativa em C++ ~30% mais rápida. |
| **TypedArray Access** | `Buffer.prototype` legado | `Uint8Array` nativo e `DataView` onde aplicável | Alinhamento com padrões ES2024 / V8 JIT fast paths. |
| **Scripts de Build** | `rimraf` e `tsc-alias` | `fs.rmSync` nativo no Node CLI e subpath imports (`#/*`) | Menos dependências externas, menor risco de segurança na supply chain. |
| **Async Context** | Timers manuais e Promises soltas | Suporte a `AsyncLocalStorage` nativo | Permite rastreamento de transações/queries em APMs (OpenTelemetry/Datadog) sem custo extra. |
| **Engine Target** | `>=20.11.0` | `>=22.0.0` (suporte a 22 LTS e 24 Current) | Permite uso de recursos modernos de linguagem e V8 12.4+/13.x. |

---

## 5. Limpeza e Remoção de Código Legado / Redundante

1. **Eliminar `rimraf` e `tsc-alias`:** Substituir no `package.json` por scripts nativos de Node.js e ESM Subpath Imports.
2. **Eliminar `conn.ping()` no `acquire()`:** Remover completamente a chamada síncrona de rede do fluxo quente de conexões ociosas.
3. **Eliminar `console.warn` em `sql.unsafe()`:** Evitar bloqueio de stdout I/O em ambientes de alta vazão.
4. **Consolidar e Mover Interfaces para `src/types.ts`:** Eliminar definições de tipos duplicadas em `connection.ts`, `pool.ts`, `packets.ts`, etc.
5. **Unificar Formatação de Datas:** Eliminar duplicidade de lógica entre `formatDateTime` (`sql.ts`) e `encodeDateTime` (`connection.ts`).

---

## 6. Proposta de Arquitetura & Estrutura de Pastas

A estrutura de pastas abaixo foi desenhada absorvendo a separação de *Commands/Types* do `mysql2` e `pg`, além da isolação de *Templates* do `postgres` de porsager, preservando estritamente a arquitetura de **protocolo** exigida:

```text
src/
├── index.ts                     # Ponto de entrada (exports públicos e facade do cliente)
├── types/                       # Centralização de tipagem separada por domínios (padrão 'pg')
│   ├── index.ts                 
│   ├── config.ts                # Interfaces de opções (ConnectionOptions, PoolOptions)
│   └── events.ts                # Definição de eventos do Driver e Pool
│
├── protocol/                    # Motor de baixo nível do Protocolo de Rede (Wire Protocol)
│   ├── buffer-reader.ts         # Leitor binário com zero-copy e otimização de ponteiros
│   ├── buffer-writer.ts         # Gravador binário com arena de memória (Slab Allocator)
│   ├── packet-parser.ts         # Machine parser de pacotes focado em alta velocidade (sem EventEmitter)
│   ├── auth.ts                  # Handshakes e plugins de autenticação (native_password, sha2)
│   └── packets/                 # Codificadores e decodificadores de pacotes específicos
│       ├── ok.ts                # OK Packet
│       ├── err.ts               # ERR Packet
│       ├── column.ts            # Column Definition Packet
│       ├── text-row.ts          # Text Resultset Row Packet
│       └── binary-row.ts        # Binary Prepared Statement Row Packet
│
├── commands/                    # Padrão Command isolando as operações da conexão (padrão 'mysql2')
│   ├── index.ts
│   ├── ping.ts                  # Lógica isolada de ping (COM_PING)
│   ├── query.ts                 # Ciclo de vida da Text Query (COM_QUERY)
│   ├── execute.ts               # Execução Binária (COM_STMT_EXECUTE)
│   └── prepare.ts               # Preparação de cache (COM_STMT_PREPARE, COM_STMT_CLOSE)
│
├── connection/                  # Gestão de streams, TCP/TLS e envio em rede (inspirado no postgres/pg)
│   ├── index.ts
│   ├── socket.ts                # Wrapper seguro para o Lifecycle de net.Socket e tls.TLSSocket
│   └── connection.ts            # Maquina de estados que junta o Socket com os Commands
│
├── pool/                        # Gerenciamento de conexões concorrentes
│   ├── index.ts
│   ├── pool.ts                  # Balanceamento de Acquire/Release passivo
│   ├── queue.ts                 # Fila FastQueue O(1) (Linked List ou Ring Buffer) 
│   ├── statement-cache.ts       # LRU nativo de Prepared Statements isolado
│   └── transaction.ts           # Wrapper para START TRANSACTION/COMMIT/ROLLBACK
│
├── template/                    # Tagged Templates Engine Otimizada ('postgres' by porsager)
│   ├── index.ts
│   ├── builder.ts               # Lógica de parse e build da sintaxe sql``
│   └── format.ts                # Funções de escaping seguras e buffer allocation escapes
│
├── errors/                      # Padronização de erros e Mapeamentos
│   └── mysql-error.ts
│
└── utils/                       # Utilitários compartilhados
    └── constants.ts             # Mapeamento do protocolo (Capabilities, Types, field flags)
```

---

## 7. Plano Detalhado de Implementação por Fases (Actionable Roadmap)

### 📌 FASE 1: Fundação, Tipagem e Reestruturação de Pastas
* **Objetivo:** Estabelecer a nova estrutura modular baseada em outros clientes modernos sem alterar o comportamento público.
- [ ] Criar `src/types/` (separando `config.ts`, `events.ts`, `index.ts`).
- [ ] Criar as pastas `src/commands/`, `src/connection/`, `src/pool/`, `src/template/`, `src/errors/` e `src/utils/`.
- [ ] Mover as constantes para `src/utils/constants.ts` e erros para `src/errors/`.
- [ ] Atualizar todos os imports e validar a compilação do TypeScript.

### 📌 FASE 2: Motor de Protocolo Zero-Alloc (Low-Level Core)
* **Objetivo:** Otimizar ao máximo a manipulação de bytes (mantendo a exata estrutura de `protocol/` definida).
- [ ] Implementar `src/protocol/buffer-reader.ts` (janela deslizante zero-copy).
- [ ] Implementar `src/protocol/buffer-writer.ts` (Slab Allocator estático de escrita).
- [ ] Reescrever `src/protocol/packet-parser.ts` para máquina síncrona sem `EventEmitter` e sem `Buffer.concat()`.
- [ ] Isolar autenticadores criptográficos modernos nativos do Node 22 em `src/protocol/auth.ts`.
- [ ] Isolar lógicas em `src/protocol/packets/` e pré-computar mapeamento de aliases de colunas (`columns.map`).

### 📌 FASE 3: Refatoração da Camada Cliente (Commands, Connection & Pool)
* **Objetivo:** Implementar os padrões `mysql2` e `porsager` para reduzir complexidade e latência.
- [ ] Criar a fila circular performática em `src/pool/queue.ts`.
- [ ] Refatorar a conexão para enviar comandos isoladamente (`src/commands/`).
- [ ] Implementar as verificações passivas temporais em `src/pool/pool.ts` (removendo `ping()` síncrono no `acquire()`).
- [ ] Implementar o cache em `src/pool/statement-cache.ts`.

### 📌 FASE 4: Tagged Template Engine & Otimizações Node 22/24+
* **Objetivo:** Otimizar o SQL builder e eliminar o tooling legado de construção.
- [ ] Portar a lógica do builder pra dentro de `src/template/builder.ts` e remover concatenação forçada.
- [ ] Substituir depêndencias velhas no `package.json` (`rimraf`, `tsc-alias`) por APIs do Node 22.
- [ ] Atualizar target pra Node `>=22.0.0` no `package.json` e atualizar Actions CI.

### 📌 FASE 5: Verificação Diária, CI & Benchmarks Automáticos
* **Objetivo:** Estabelecer barreiras intransponíveis contra perdas de velocidade e bugs.
- [ ] Garantir 100% dos testes unitários e de integração (`Jest` atualizado) aprovarem com as mudanças de diretório.
- [ ] Criar script de testes `benchmarks/` que rode sob `mitata` ou `tinybench` mapeando consumo de RAM (Heap) e ops/sec.
- [ ] Validar compatibilidade do fluxo Node 22 LTS e V24 sob o Github Actions.
