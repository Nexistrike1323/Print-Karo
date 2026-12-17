import express from 'express';
import { createPrintApiRouter } from '../server/printEngine.ts';

const app = express();
const printRouter = createPrintApiRouter();

app.use('/api', printRouter);
app.use('/', printRouter);

export default app;
