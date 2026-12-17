# @sap/vite-plugin-leanix-custom-report

A Vite plugin for developing SAP LeanIX Custom Reports with hot reload, TypeScript support, and seamless deployment.

## Features

- 🚀 Fast development with Vite's hot module replacement
- 📦 Automatic bundling and optimization for SAP LeanIX reports
- 🔧 Built-in TypeScript support
- 📤 One-command deployment to SAP LeanIX workspace
- ⚛️ Optimized for React with TypeScript

## Prerequisites

- Node.js 24+ and npm/yarn/pnpm
- A SAP LeanIX workspace with API access

## Get Started

1. Install vite and this plugin with your favorite package manager, here use npm as example:

```bash
npm install vite @sap/vite-plugin-leanix-custom-report
```

2. Create a `vite.config.ts` file in your project root to config vite to actually use this plugin:

```ts
import { fileURLToPath, URL } from 'node:url';
import leanix from '@sap/vite-plugin-leanix-custom-report';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [leanix()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url))
    }
  },
  build: {
    rollupOptions: {
      input: {
        app: './index.html'
      }
    }
  }
});
```

3. Create an `./index.html` file that will be the entry point to you app:

```html
<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Vite App</title>
  </head>
  <body>
    <div id="app"></div>
    <script type="module" src="/src/main.js"></script>
  </body>
</html>
```

4. Create an `./src/main.js` file that you can use to add some behavior to your HTML page and/or import a framework such as Vue, React, etc.

5. Add the "upload" command to the "script" section of your `package.json` file:

```json
{
  "scripts": {
    "upload": "vite build --mode upload"
  }
}
```

6. Make sure that the package.json file contains a "name", "version", and "description", and add the "leanixReport" section as follows:

```json
{
  "name": "your-report-name",
  "version": "0.0.0",
  "description": "Description of the report",
  "leanixReport": {
    "title": "Your Report Title",
    "defaultConfig": {}
  }
}
```

7. Authenticate with your SAP LeanIX workspace. The recommended way is OAuth via the CLI:

```bash
npx lxr login
```

This opens a browser window, completes the OAuth flow, and saves credentials to `~/.leanix/lxr.json` (shared across all reports on the machine).

Alternatively, you can create a `lxr.json` file manually in your project root with an API token:

```json
{
  "host": "<your workspace instance here, e.g. demo-eu.leanix.net>",
  "apitoken": "<your workspace api token here>"
}
```

A project-level `lxr.json` takes precedence over the user-level one.

⚠️ **Security Note**: Add `lxr.json` to your `.gitignore`. This file stores sensitive credentials (OAuth tokens and/or API tokens) and must never be committed to version control.

8. You are now ready to start developing your report by issuing the following command

```bash
npm run dev
```

## Content Security Policy

The dev server follows the managed-report resource restrictions from [leanix/reports#643](https://github.com/leanix/reports/pull/643): resources are denied by default, with allowances for same-origin scripts and styles, inline styles, same-origin/data/blob images, and fonts from the report origin or `https://cdn.jsdelivr.net/npm/@sap-theming/`. Workers, child frames, objects, forms, base overrides and popups are blocked; scripts, same-origin access and downloads are allowed by the sandbox.

The policy is intentionally softer for development: external HTTP(S) `fetch`/XHR is allowed, as are inline scripts for Vite/React refresh and the specific HMR WebSocket origin (including custom `server.ws` or legacy `server.hmr` settings). CSP cannot restrict requests to GET, so other HTTP methods are also permitted.

External `<script src="https://cdn.example.com/lib.js">` tags remain blocked: allowing API connections does not allow third-party scripts. Install third-party libraries with npm and import them instead.

## Troubleshooting

**Common Issues:**

- **Build fails**: Ensure all required package.json fields are present
- **Upload fails**: Verify your credentials in `lxr.json` (run `npx lxr login` to re-authenticate)
- **Report not loading**: Check browser console for JavaScript errors

## Internal-only: `lxr store-upload`

> ⚠️ **INTERNAL SAP LeanIX USE ONLY.** Regular customers publish reports with `vite build --mode upload` (see step 5 above). The `store-upload` command exists so LeanIX-internal reports can be published to the Extension Hub and is documented here only for internal contributors.

Publishes a compiled report bundle to the Extension Hub for a given store asset id:

```bash
npx lxr store-upload <asset-id> [--store-host <hostname-or-url>]
```

Prerequisites:

- You must be authenticated (`npx lxr login` or a project-level `lxr.json` with an API token).
- `lxr.json`'s `host` is the workspace host used for authentication. For example, use `test-app-1.leanix.net` when exchanging an API token for the test cluster.
- `package.json` must include a `leanixReport.id` (in addition to the fields required for regular uploads):

```json
{
  "leanixReport": {
    "title": "Your Report Title",
    "id": "net.leanix.myreport",
    "defaultConfig": {}
  }
}
```

The command runs `vite build` from the project root, packages `dist/` into `bundle.tgz`, and POSTs it to `https://exthub.leanix.net/services/torg/v1/assetversions/<asset-id>/payload`. It reuses the same credentials as the reports-service upload (OAuth or apitoken from `lxr.json`).

To upload to another Extension Hub environment, pass its host separately from the authentication host:

```bash
npx lxr store-upload <asset-id> --store-host test-exthub.leanix.net
```

## Learn More

- [SAP LeanIX Custom Reports](https://help.sap.com/docs/leanix/ea/custom-reports)
