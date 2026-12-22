# Laptop Random

A tiny OpenAI-compatible text generator. No GPU, weights, Python, npm install or external service needed. It generates a randomized sentence, not an answer to the prompt. One word separated by whitespace is one token. Text requests are limited to 64 KiB.

## Standalone

From the extracted ZIP root, use Node.js 24.12 or later:

```sh
node examples/laptop/model.mjs
```

Open http://127.0.0.1:8000/ and refresh for another sentence. The HTTP server binds only to loopback. Set `MODEL_PORT` to use another port. In another terminal:

```sh
curl -fsS http://127.0.0.1:8000/v1/models
curl -N http://127.0.0.1:8000/v1/chat/completions -H 'Content-Type: application/json' -d '{"model":"laptop-random","messages":[{"role":"user","content":"Hello"}],"stream":true,"stream_options":{"include_usage":true}}'
```

For a JSON response omit `stream`. The generator accepts `max_tokens` or `max_completion_tokens`. Ctrl+C stops it.

## In the Yolo Auto Community preview

The ZIP includes the connector, not the whole control plane. Start `npm run dev` in a Yolo Auto Community checkout after `npm ci`. Instead of running the standalone command, run this from the extracted ZIP root in a second terminal:

```sh
node examples/laptop/run.mjs 8080
```

Replace 8080 with your preview port. From the full project the equivalent command is `npm run example -- 8080`. This starts both the generator and the real outbound connector in a single process. Registration is limited to the local preview, never a production instance.

Open `http://127.0.0.1:8080/local`, find **demo/laptop** in Fleet, and choose **API key**, **Create API key**, then **Test key**. Save your key privately before dismissing the dialog. The API model name in the router is `demo/laptop`. Requests go through real key authentication, quota checks, worker selection, streaming and usage recording.

The launcher keeps only the two registration IDs under `data/`. On restart it rotates the token for its own offline worker. It never takes over a different endpoint or resumes a drained worker. Restart from the same folder. To remove the example, drain and revoke its worker in Fleet, then delete the endpoint. Stop the local process with Ctrl+C. The launcher never needs your personal API key.
