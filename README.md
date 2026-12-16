# Poker-demo

A demo poker room server built with Express and WebSockets.

## Requirements

- Node.js 18 or newer
- npm

## Setup

```bash
cd poker-demo/server/poker-demo/client/poker-demo/server
npm install
```

## Usage

Start the development server:

```bash
npm run dev
```

The server runs on `http://localhost:4000` by default. Set a different port with the `PORT` environment variable:

```bash
PORT=5000 npm run dev
```

Check that the server is running:

```bash
curl http://localhost:4000/health
```

The health endpoint returns:

```json
{"ok":true}
```
