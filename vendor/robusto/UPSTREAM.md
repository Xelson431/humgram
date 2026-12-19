# ROBUSTO (vendored)

- Upstream: <https://github.com/aicodix/robusto>
- Commit vendored: `ef1e20303322d9d0e67d3dd5bf600d8a14661779` (2026-12-16, "lowered the default memory of the repeater to 1 mib")
- Files taken unmodified from the repository root:

  | File | SHA-256 |
  | --- | --- |
  | `encoder_48000.wasm` | `9f2817cd56af1df1ff7dffa6b2c390b6ae2b777ecb5c39d11cc657a53f628c39` |
  | `decoder_48000.wasm` | `bde07efdbe4aafb2076d6806e97b7244a3031d4b863b7f5a9d84291fa1749636` |
  | `encoder_44100.wasm` | `9554b78748101af76821d3612ce29a62e8b828fd7c33cbf47c670c9ced43b5a8` |
  | `decoder_44100.wasm` | `8506e1403379fafb2c3fe74bb9d0d53192d0ecffca14203f0387a6f1471d7255` |

- Licence: 0BSD, Copyright 2026 Ahmet Inan — see [LICENSE](LICENSE).
- Do not patch these binaries. ROBUSTO's air interface is frozen upstream; to update, replace all four files from a
  newer upstream commit, refresh this table and rerun `npm test` + the browser e2e.
- How Humgram calls the modules (from `js/modem.js`): encoder exports `audio`, `payload` buffers and
  `start / begin / next / stop`; decoder exports `samples`, `payload`, `call_sign`, `stats` buffers and
  `feed / events / busy / payload_length / oper_mode`. `__wasm_call_ctors()` is invoked once after instantiation.
  The decoder lags the input by a few symbols; offline callers must push silence while `busy()` (`modem.flush()`).
