import path from 'node:path';
import dotenv from 'dotenv';
import express from 'express';
import { createServer as createViteServer } from 'vite';
import { createPrintApiRouter, refreshOsPrinters } from './server/printEngine.ts';

dotenv.config();

const PORT = Number(process.env.PORT) || 3000;

async function startServer() {
  await refreshOsPrinters(true);

  const app = express();
  app.use('/api', createPrintApiRouter());

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`PRINT KARO (PURAVI GRAPHICS) server listening on http://0.0.0.0:${PORT}`);
  });
}

void startServer();
