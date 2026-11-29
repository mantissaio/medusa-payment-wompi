## [1.1.1](https://github.com/mantissaio/medusa-payment-wompi/compare/v1.1.0...v1.1.1) (2026-11-29)


### Bug Fixes

* check paid amount and reject test transactions when sandbox is disabled ([0474f14](https://github.com/mantissaio/medusa-payment-wompi/commit/0474f149e959cf3dcf8a193387207b2487a8074e))
* harden provider and client against hostile input, add adversarial tests ([3e929e6](https://github.com/mantissaio/medusa-payment-wompi/commit/3e929e6790cebee074c529f420415058a2f323f3))
* make the payment-link route idempotent ([6a752f7](https://github.com/mantissaio/medusa-payment-wompi/commit/6a752f7fea233208674c3a9cc9bd281728d62d24))
* only authorize payments Wompi reports as approved and verify webhooks against the raw body ([ab3506c](https://github.com/mantissaio/medusa-payment-wompi/commit/ab3506c95b563b42d8b6b2f68a7e4e5082b4c21a))
* **types:** add fields missing from Wompi transaction responses ([4d7baff](https://github.com/mantissaio/medusa-payment-wompi/commit/4d7baff35b4a48794b3303e9ea13eff42e85254c))
* **types:** align ResultadoTransaccion names with the Wompi docs ([f4a5629](https://github.com/mantissaio/medusa-payment-wompi/commit/f4a5629e3019bccb2c7ed02217a8f000ac7ec06c))

# [1.1.0](https://github.com/mantissaio/medusa-payment-wompi/compare/v1.0.0...v1.1.0) (2026-10-12)


### Bug Fixes

* use @medusajs/framework/zod for Medusa >=2.14 compatibility ([3db4871](https://github.com/mantissaio/medusa-payment-wompi/commit/3db48711bd389d096931cbf960e55f2ab1103b15))


### Features

* sync types with Wompi API (Nequi, tapOnPhone) and add list endpoints ([526c579](https://github.com/mantissaio/medusa-payment-wompi/commit/526c579138b1fa7ddb57dad26891a29fe80dc9b2))

# 1.0.0 (2026-03-30)


### Bug Fixes

* use Node.js lts/* in CI workflows for semantic-release compatibility ([b5c4efa](https://github.com/mantissaio/medusa-payment-wompi/commit/b5c4efa24568b90fa16f183213bb7e52f3a3590a))


### Features

* initial implementation of Wompi payment provider for MedusaJS v2 ([3c94102](https://github.com/mantissaio/medusa-payment-wompi/commit/3c94102fc179ad8807b74d18d9ec1de46477c16a))
