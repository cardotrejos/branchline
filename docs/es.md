# Branchline en tu cuenta

Branchline reúne los PR, las pruebas fallidas y los despliegues de tus repositorios personales de GitHub. El panel se actualiza en Cloudflare aunque apagues tu computador.

Elige una de las dos rutas. Necesitas una cuenta de Cloudflare con Workers y un subdominio workers.dev, además de una cuenta personal de GitHub. El consumo se rige por los límites y precios de tus proveedores.

## Con Node.js 24 y npm

```sh
npx https://github.com/cardotrejos/branchline/releases/download/v0.1.0/create-branchline.tgz
```

Inicia sesión en Cloudflare. Revisa la cuenta seleccionada y el plan antes de confirmar. El instalador crea el Worker **branchline-oss**, comprueba el acceso privado y abre el panel. Guarda una copia cifrada de la carpeta de esa cuenta en `~/.branchline-oss/`.

Agrega `--check` para comprobar el paquete sin conectarte a Cloudflare, `--plan` para ver el plan o `--open --code` para obtener un código nuevo de dos minutos. Para actualizar, ejecuta el comando de la nueva versión con el mismo perfil.

## Desde el navegador

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/cardotrejos/branchline/tree/main/deploy)

1. Crea un Worker nuevo como **branchline-personal**. Mantén privada la copia que Cloudflare crea en GitHub. Conserva los comandos de compilación y despliegue.
2. Genera dos valores aleatorios distintos de 32 a 128 letras y números con tu gestor de contraseñas. Guárdalos como secretos de ejecución en Cloudflare. Si el asistente no los pide, ve a **Settings → Variables and Secrets** del Worker, elige **Secret** y despliega la configuración.
3. Usa **BRANCHLINE_OWNER_CODE** una sola vez para entrar. Conserva **BRANCHLINE_VAULT_SECRET** sin cambios. Protege las credenciales de GitHub y nunca debes escribirlo en la pantalla de acceso.
4. Si pierdes el acceso, reemplaza únicamente **BRANCHLINE_OWNER_CODE** por otro secreto aleatorio en Cloudflare y vuelve a desplegar la configuración.

## Conecta GitHub

En **Settings**, pulsa **Add a passkey** antes de cerrar sesión. En **Project sync** escribe tu usuario personal de GitHub y pulsa **Connect GitHub**. Crea la App privada y elige **Only select repositories**. Al terminar, abre **Overview**. Puedes activar el inicio de sesión con GitHub mediante una segunda App privada sin permisos sobre repositorios.

La App de sincronización tiene acceso de solo lectura a metadatos y resultados de CI. No solicita permiso para leer código ni escribir en GitHub. Esta versión deja fuera los repositorios de organizaciones, el alojamiento Git y los ejecutores de CI.

[Actualización, recuperación y eliminación](install.md) · [Licencia MIT](../LICENSE)
