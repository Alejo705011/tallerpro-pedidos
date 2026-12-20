# TallerPro — Gestión de Pedidos Personalizados (Cloudflare Pages + D1)

Aplicación web para talleres de pedidos personalizados (avisos publicitarios, acrílicos 3D, estampados, carpintería, repostería, imprenta, etc.) con recibos PDF/PNG, cotizaciones, calendario real de carga de taller, directorio de clientes, privacidad en mostrador e imagen de diseño acordada.

Funciona en **dos modos automáticamente**:
- **Cloudflare Pages + D1 (recomendado):** guarda todos tus pedidos, cotizaciones, configuración e imágenes en la nube (sincronizados entre PC y celular).
- **Local / GitHub Pages:** si se abre sin Cloudflare Functions, usa `localStorage` del navegador como respaldo.

---

## Estructura del repositorio

```text
.
├── index.html                  # App completa (frontend + DataStore conectado a /api/workspace)
├── functions/
│   └── api/
│       └── workspace.js        # Cloudflare Pages Function (API REST conectada a D1)
├── schema.sql                  # Esquema SQL de referencia (las tablas también se crean solas)
└── README.md
```

---

## Despliegue en Cloudflare Pages + D1 (usando tu repo de GitHub)

### 1. Sube estos archivos a tu repositorio existente en GitHub
Asegúrate de actualizar `index.html` y subir la carpeta `functions/api/workspace.js` (y `schema.sql`).

### 2. Crea la base de datos D1 en Cloudflare
1. Entra a [dash.cloudflare.com](https://dash.cloudflare.com).
2. En el menú izquierdo ve a **Storage & Databases → D1 SQL Database**.
3. Clic en **Create** → ponle de nombre `tallerpro-db` → **Create**.
   - *(Opcional)* En la pestaña **Console** de la base D1 puedes pegar y ejecutar el contenido de `schema.sql`, aunque `workspace.js` también crea las tablas automáticamente al primer uso.

### 3. Conecta tu repositorio de GitHub a Cloudflare Pages
1. Ve a **Workers & Pages → Create → Pages → Import an existing Git repository**.
2. Selecciona tu repositorio de la app Taller en GitHub.
3. En **Build settings**:
   - **Framework preset:** `None`
   - **Build command:** *(déjalo vacío)*
   - **Build output directory:** `/` *(o `.`)*
4. Clic en **Save and Deploy**.

### 4. Agrega el Binding de D1 (obligatorio) y el PIN (recomendado)
En tu proyecto de Cloudflare Pages ve a **Settings → Bindings** (o **Settings → Functions → D1 database bindings**):

| Tipo | Nombre exacto de variable | Valor | Obligatorio |
| :--- | :--- | :--- | :---: |
| **D1 database binding** | `DB` | Selecciona `tallerpro-db` | **Sí** |
| **Environment variable (Secret)** | `TALLER_PIN` | Tu clave/PIN del taller (ej. `4829` o una contraseña) | Recomendado |

> **Importante:** agrega el binding `DB` (y `TALLER_PIN` si deseas proteger el acceso) en **Production** (y en **Preview** si también usas ramas de prueba). Luego haz un **Retry deployment** en **Deployments** para que tome el nuevo binding.

### 5. Verifica que quedó conectado
Abre la URL de tu proyecto (`https://tu-proyecto.pages.dev`):
- Si configuraste `TALLER_PIN`, te pedirá el PIN al entrar.
- En el encabezado aparecerá la insignia verde **`☁ D1 guardado`** / **`☁ D1 sincronizado`**.
- Al crear o editar pedidos desde el computador y abrir la misma URL en el celular, verás exactamente los mismos datos.
