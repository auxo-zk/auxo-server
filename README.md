# Auxo DKG server

Backend of Auxo's DKG committees on Mina. It serves the committee app, relays the dealings and responses of members, and does every step that needs no member: opening, closing and settling batches, publishing totals, opening requests and decrypting them.

It has no authority. Everything it does could be done by anyone, and its keys only pay fees. It never receives a member key, a share or a wallet key.

The contracts, the member functions and the HTTP API are described in `docs/SERVICE_HANDOFF.md` of the `Distributed-key-generation` repository. A running server shows its endpoints at `/api`.

## Processes

o1js cannot create proofs concurrently in one process, so each kind of job has its own. All of them share a MongoDB database and read the network themselves, so they can start in any order and be restarted at any time.

| Command                           | Work                                                   | Fee payer              |
| --------------------------------- | ------------------------------------------------------ | ---------------------- |
| `npm start`                       | HTTP API                                               |                        |
| `npm run start:worker batches`    | Open, close and settle batches, relay dealings         | `FEE_PAYER_BATCHES`    |
| `npm run start:worker keys`       | Derive the public keys and dealings of settled batches |                        |
| `npm run start:worker totals`     | Publish the encrypted totals of collections            | `FEE_PAYER_TOTALS`     |
| `npm run start:worker requests`   | Open, extend and expire requests, relay responses      | `FEE_PAYER_REQUESTS`   |
| `npm run start:worker decryption` | Decrypt requests                                       | `FEE_PAYER_DECRYPTION` |

Workers compile their programs first, which takes about a minute without cache. A worker finishes its current job after `SIGTERM`, which can take up to half an hour for `decryption`.

Run each worker only once. Two of the same kind would use the same nonces.

## Setup

Needs Node.js 22 and MongoDB. `@auxo-dev/dkg` is not on npm yet, so `package.json` uses a file that must exist in `../Distributed-key-generation/pkg`. For Docker or CI, copy that file into this repository.

```sh
npm install
cp .env.example .env # then fill it in
docker compose up -d # MongoDB, if you do not have one
npm run build
npm start
```

Settings are described in `.env.example`. These need attention:

-   **`COMMITTEE_REGISTRY` and `REQUEST_REGISTRY`** must be the same as in the app.
-   **`START_BLOCK`** is a block just before the registries were deployed. Archive nodes only search a limited number of blocks at once, so without it a start reads the whole chain for every contract.
-   **`SERVE_MODE`** is `all` by default: the server pays for every contract of the registries, and anyone can register one. Watch the balance of the fee payers, and use `approved` with `APPROVED_CONTRACTS` if strangers spend it.
-   **`MAX_TOTAL`** is the largest value that a total can have. A larger one cannot be decrypted until this setting is increased.

## Tests

```sh
npm test # Whole flow on a local network without proofs, 2 minutes
npm run test:proofs # Verification of real proofs, 30 seconds
npm run lint
```

Tests start their own database, which needs `mongod` in the `PATH`. `LOGS=1` shows what the workers do.
