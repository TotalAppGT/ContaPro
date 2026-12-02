import dotenv from 'dotenv';
dotenv.config();

import express from 'express';
import cors from 'cors';
import { tenantResolver } from './middleware/tenantResolver';
import { authMiddleware } from './middleware/auth';
import authRoutes from './routes/auth';
import tenantsRoutes from './routes/tenants';
import contabilidadRoutes from './routes/contabilidad';
import conciliacionRoutes from './routes/conciliacion';
import satRoutes from './routes/sat';
import subscriptionsRoutes from './routes/subscriptions';
import adminRoutes from './routes/admin';
import ventasRoutes from './routes/ventas';
import comprasRoutes from './routes/compras';
import clientesRoutes from './routes/clientes';
import usersRoutes from './routes/users';
import notificacionesRoutes from './routes/notificaciones';
import reportesFinancierosRoutes from './routes/reportes-financieros';
import auditoriaRoutes from './routes/auditoria';
import iaRoutes from './routes/ia';
import whatsappRoutes from './routes/whatsapp';
import { seedMasterTenant } from './services/seedMaster';
import { startAlertScheduler } from './services/alertScheduler';
import { procesarVencimientos } from './lib/vencimientos';
import fs from 'fs';
import path from 'path';
import pool from './db/pool';

const app = express();
const PORT = parseInt(process.env.PORT || '3001', 10);

const allowedOrigins = (process.env.CORS_ORIGINS || process.env.APP_URL || '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);
app.use(cors({
  origin: allowedOrigins.length > 0 ? allowedOrigins : false,
  credentials: true,
}));
app.use(express.json({ limit: '10mb', verify: (req, _res, buf) => { (req as any).rawBody = buf; } }));
app.use(express.urlencoded({ extended: true }));
app.use(tenantResolver);

// --- Rutas pÃºblicas (sin auth) ---

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    service: 'ContaPro API',
    version: '1.0.0',
  });
});

// --- Rutas API (con auth selectivo) ---

const PUBLIC_API = ['/auth/login', '/auth/register', '/auth/firebase', '/auth/firebase-register', '/subscriptions/plans', '/subscriptions/webhook', '/notificaciones/webhook', '/whatsapp/webhook', '/health'];
app.use('/api', (req, res, next) => {
  if (PUBLIC_API.some(p => p === req.path || (req.path.startsWith(p) && p.includes('webhook')))) {
    return next();
  }
  authMiddleware(req, res, next);
});

app.use('/api/auth', authRoutes);
app.use('/api/tenants', tenantsRoutes);
app.use('/api/contabilidad', contabilidadRoutes);
app.use('/api/reportes-financieros', reportesFinancierosRoutes);
app.use('/api/auditoria', auditoriaRoutes);
app.use('/api/ia', iaRoutes);
app.use('/api/conciliacion', conciliacionRoutes);
app.use('/api/sat', satRoutes);
app.use('/api/subscriptions', subscriptionsRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/ventas', ventasRoutes);
app.use('/api/compras', comprasRoutes);
app.use('/api/clientes', clientesRoutes);
app.use('/api/users', usersRoutes);
app.use('/api/notificaciones', notificacionesRoutes);
app.use('/api/whatsapp', whatsappRoutes);

// --- Frontend estÃ¡tico (sin auth) ---

const frontendPath = path.join(__dirname, '..', '..', 'frontend', 'dist');
app.use(express.static(frontendPath));

app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) {
    res.status(404).json({ error: 'Ruta no encontrada' });
    return;
  }
  const file = path.join(frontendPath, 'index.html');
  if (fs.existsSync(file)) res.sendFile(file);
  else res.status(200).send('ContaPro - Frontend no compilado. Ejecuta: cd frontend && npm run build');
});

// --- Error handler ---

app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  console.error('Error:', err);
  res.status(500).json({ error: 'Error interno del servidor' });
});

async function startup() {
  try {
    const schemaPath = path.join(__dirname, '..', '..', 'database', 'schema.sql');
    if (fs.existsSync(schemaPath)) {
      const sql = fs.readFileSync(schemaPath, 'utf-8');
      await pool.query(sql);
      console.log('Schema aplicado correctamente.');
    }
  } catch (e: any) {
    console.error('Error schema:', e.message);
  }

  // Migraciones idempotentes (corren siempre, no dependen del schema.sql)
  try {
    await pool.query("ALTER TABLE tenants ADD COLUMN IF NOT EXISTS alerta_dia VARCHAR(2) DEFAULT '1'");
    await pool.query("ALTER TABLE tenants ADD COLUMN IF NOT EXISTS alerta_hora VARCHAR(5) DEFAULT '08:00'");
    await pool.query("ALTER TABLE tenants ADD COLUMN IF NOT EXISTS nombre_whatsapp VARCHAR(100)");
      await pool.query("ALTER TABLE tenants ADD COLUMN IF NOT EXISTS ultima_alerta DATE");
      await pool.query("ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS aviso_vencimiento TIMESTAMPTZ");
      await pool.query("ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS aviso_vencido TIMESTAMPTZ");
      await pool.query("ALTER TABLE users DROP CONSTRAINT IF EXISTS users_rol_check");
      await pool.query("ALTER TABLE users ADD CONSTRAINT users_rol_check CHECK (rol IN ('owner','admin','contador','auxiliar','cliente_viewer'))");
      await pool.query("ALTER TABLE sales_book ADD COLUMN IF NOT EXISTS fecha_vencimiento DATE");
      await pool.query("ALTER TABLE sales_book ADD COLUMN IF NOT EXISTS monto_pagado NUMERIC DEFAULT 0");
      await pool.query("ALTER TABLE purchases_book ADD COLUMN IF NOT EXISTS fecha_vencimiento DATE");
      await pool.query("ALTER TABLE purchases_book ADD COLUMN IF NOT EXISTS monto_pagado NUMERIC DEFAULT 0");
    await pool.query(`
      CREATE TABLE IF NOT EXISTS whatsapp_messages (
        id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
        wa_id VARCHAR(20) NOT NULL,
        direction VARCHAR(10) NOT NULL CHECK (direction IN ('inbound','outbound')),
        body TEXT,
        wamid VARCHAR(100),
        meta_timestamp VARCHAR(20),
        status VARCHAR(20) DEFAULT 'received',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_wa_msgs_tenant ON whatsapp_messages (tenant_id);
      CREATE INDEX IF NOT EXISTS idx_wa_msgs_waid ON whatsapp_messages (wa_id);
    `);
    console.log('Migraciones aplicadas correctamente.');
  } catch (e: any) {
    console.error('Error migracion:', e.message);
  }

  app.listen(PORT, async () => {
    console.log(`ContaPro corriendo en puerto ${PORT}`);
    await seedMasterTenant();
    startAlertScheduler();
    setInterval(() => {
      procesarVencimientos().catch((e) => console.error('[Vencimientos]', e.message));
    }, 60 * 60 * 1000);
    setTimeout(() => {
      procesarVencimientos().catch(() => {});
    }, 30_000);
  });
}

startup();

export default app;

