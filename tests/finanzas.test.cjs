const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
let server, browser, url;
let versionWorkerPrueba = 0;

before(async () => {
    const root = path.resolve(__dirname, '..');
    server = http.createServer((req, res) => {
        const pathname = new URL(req.url, 'http://localhost').pathname;
        const ruta = pathname.startsWith('/app-prueba/') ? pathname.slice('/app-prueba'.length) : pathname;
        const file = path.resolve(root, '.' + (ruta === '/' ? '/index.html' : ruta));
        if (!file.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
        fs.readFile(file, (error, data) => {
            if (error) { res.writeHead(404).end(); return; }
            res.setHeader('Content-Type', file.endsWith('.js') ? 'text/javascript' :
                file.endsWith('.css') ? 'text/css' : file.endsWith('.png') ? 'image/png' : file.endsWith('.webmanifest') ? 'application/manifest+json' : 'text/html');
            if (file.endsWith('sw.js') && versionWorkerPrueba) data = Buffer.from(data.toString().replace('2026-11-28-destinos-1.1.4', '2026-11-23-prueba-' + versionWorkerPrueba));
            res.end(data);
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${server.address().port}`;
    browser = await chromium.launch({ headless: true,
        ...(process.env.BROWSER_CHANNEL ? { channel: process.env.BROWSER_CHANNEL } : {}) });
});
after(async () => { await browser?.close(); await new Promise(resolve => server?.close(resolve)); });

async function abrir(t, grupo = false) {
    const context = await browser.newContext();
    t.after(() => context.close());
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('dialog', dialog => dialog.accept());
    await page.goto(url);
    assert.deepEqual(errors, [], 'La aplicación debe arrancar sin errores');
    await page.evaluate(grupo => {
        const datos = crearDatosIniciales();
        datos.nominas = [{ version: 1, id: 'n1', referencia: 'Pago de prueba', periodo: 'semanal',
            montoCentavos: 100000, reparto: [{ id: 'deudas', nombre: 'Deudas', porcentaje: 100, montoCentavos: 100000 }] }];
        datos.gruposDeudas = [{ id: 'g1', nombre: 'Grupo de prueba', modalidad: grupo ? 'grupo' : 'individual', movimientosFondo: [] }];
        datos.deudas = [{ id: 'd1', nombre: 'Deuda de prueba', grupoId: 'g1', objetivoCentavos: 10000,
            prioridad: 1, aportaciones: [], aportacionesNomina: [], transferencias: [], liquidada: false }];
        if (!aplicarDatos(datos) || !guardar()) throw new Error('No se pudo preparar el caso');
        mostrarDeudas();
        campoNominaOrigen.value = 'n1';
        actualizarCategoriasOrigen();
        campoCategoriaOrigen.value = 'deudas';
    }, grupo);
    return { page, errors };
}

test('arranque, cálculos existentes, apartado, corrección desde el formulario y recarga', async t => {
    const { page, errors } = await abrir(t);
    assert.equal(await page.evaluate(() => { ejecutarPruebas(); return fallos; }), 0);
    assert.equal(await page.evaluate(() => registrarApartadoConNomina('deuda', 'd1', '50')), true);
    assert.equal(await page.evaluate(() => calcularDisponibleCategoria(nominas[0], 'deudas', obtenerApartadosNomina()).disponibleCentavos), 95000);
    await (await controlPrueba(page,'#motivo-correccion')).fill('Cantidad equivocada');
    await (await controlPrueba(page,'#deshacer-cambio')).click();
    assert.match(await page.locator('#mensaje-correccion').textContent(), /Corrección guardada/);
    await page.reload();
    assert.deepEqual(await page.evaluate(() => ({ disponible: calcularDisponibleCategoria(nominas[0], 'deudas', obtenerApartadosNomina()).disponibleCentavos,
        historial: historialCorrecciones.length, reserva: calcularReservaDeuda(deudas[0]), habilitado: guardadoHabilitado })),
    { disponible: 100000, historial: 2, reserva: 0, habilitado: true });
    assert.deepEqual(errors, []);
});

test('distribución y modalidad se revierten sin liberar dos veces la nómina', async t => {
    const { page, errors } = await abrir(t, true);
    const result = await page.evaluate(() => {
        const revertir = () => deshacerUltimoCambio('Prueba de corrección', ultimaCorreccionDisponible().id);
        const disponible = () => calcularDisponibleCategoria(nominas[0], 'deudas', obtenerApartadosNomina()).disponibleCentavos;
        const apartado = registrarApartadoGrupo('g1', '100');
        distribuirFondoGrupo('g1');
        const asignado = calcularReservaDeuda(deudas[0]);
        const deshecho = revertir();
        const fondo = resumirFondoGrupo(gruposDeudas[0]).fondoCentavos;
        const saldo = disponible();
        cambiarModalidadGrupo('g1', 'individual');
        const individual = gruposDeudas[0].modalidad;
        const modalidadDeshecha = revertir();
        const final = disponible();
        const apartadoDeshecho = revertir();
        return { apartado, asignado, deshecho, fondo, saldo, individual, modalidadDeshecha,
            final, apartadoDeshecho, libre: disponible(), registros: historialCorrecciones.length };
    });
    assert.deepEqual(result, { apartado: true, asignado: 10000, deshecho: true, fondo: 10000,
        saldo: 90000, individual: 'individual', modalidadDeshecha: true, final: 90000,
        apartadoDeshecho: true, libre: 100000, registros: 6 });
    await page.reload();
    assert.equal(await page.evaluate(() => guardadoHabilitado), true);
    assert.deepEqual(errors, []);
});

test('un pago confirmado bloquea la reversión y no libera disponibilidad', async t => {
    const { page } = await abrir(t);
    const result = await page.evaluate(() => {
        registrarApartadoConNomina('deuda', 'd1', '100');
        liquidarDeuda('d1');
        return { liquidada: deudas[0].liquidada,
            deshecho: deshacerUltimoCambio('No permitido', ultimaCorreccionDisponible().id),
            disponible: calcularDisponibleCategoria(nominas[0], 'deudas', obtenerApartadosNomina()).disponibleCentavos };
    });
    assert.deepEqual(result, { liquidada: true, deshecho: false, disponible: 90000 });
});

test('fallo de almacenamiento revierte el cambio y no añade historial', async t => {
    const { page } = await abrir(t);
    assert.deepEqual(await page.evaluate(() => {
        const original = Storage.prototype.setItem;
        Storage.prototype.setItem = () => { throw new Error('Espacio agotado'); };
        const registrado = registrarApartadoConNomina('deuda', 'd1', '50');
        Storage.prototype.setItem = original;
        return { registrado, historial: historialCorrecciones.length, reserva: calcularReservaDeuda(deudas[0]) };
    }), { registrado: false, historial: 0, reserva: 0 });
});

test('copias antiguas, historial corrupto y reversión repetida', async t => {
    const { page } = await abrir(t);
    assert.deepEqual(await page.evaluate(() => {
        registrarApartadoConNomina('deuda', 'd1', '50');
        const id = ultimaCorreccionDisponible().id;
        const paquete = copiar(construirPaquete());
        const corrupto = copiar(paquete);
        corrupto.historialCorrecciones[0].despues.deudas[0].objetivoCentavos = 1;
        const rechazado = !aplicarDatos(corrupto);
        const intacto = calcularReservaDeuda(deudas[0]) === 5000;
        const primera = deshacerUltimoCambio('Error', id);
        const segunda = deshacerUltimoCambio('Error repetido', id);
        delete paquete.historialCorrecciones;
        const antigua = aplicarDatos(paquete);
        return { rechazado, intacto, primera, segunda, antigua, historial: historialCorrecciones.length };
    }), { rechazado: true, intacto: true, primera: true, segunda: false, antigua: true, historial: 0 });
});

test('borrado total conserva claves ajenas y bloquea otra pestaña', async t => {
    const { page } = await abrir(t);
    await page.evaluate(() => { localStorage.setItem('ajena', 'conservar'); registrarApartadoConNomina('deuda', 'd1', '50'); });
    const otra = await page.context().newPage();
    await otra.goto(url);
    await (await controlPrueba(page,".zona-borrado > summary")).click();
    await Promise.all([page.waitForEvent('load'), borrarTodoEnPrueba(page)]);
    assert.deepEqual(await page.evaluate(() => ({ deudas: deudas.length, grupos: gruposDeudas.length,
        nominas: nominas.length, historial: historialCorrecciones.length, ahorro: movimientosAhorros.length,
        ajena: localStorage.getItem('ajena'), guardado: guardadoHabilitado })),
    { deudas: 0, grupos: 0, nominas: 0, historial: 0, ahorro: 0, ajena: 'conservar', guardado: true });
    await otra.waitForFunction(() => reinicioDetectado);
    assert.equal(await otra.evaluate(() => guardar()), false);
});

test('registro nuevo normalizado, corrección fallida y motivo obligatorio', async t => {
    const { page } = await abrir(t);
    assert.deepEqual(await page.evaluate(() => {
        deudas.push({ id: 'd2', nombre: 'Otra deuda', grupoId: null, objetivoCentavos: 20000,
            prioridad: 2, aportaciones: [], liquidada: false });
        const guardado = guardar();
        const id = ultimaCorreccionDisponible().id;
        const sinMotivo = deshacerUltimoCambio('  ', id);
        const original = Storage.prototype.setItem;
        Storage.prototype.setItem = () => { throw new Error('Sin espacio'); };
        const fallo = deshacerUltimoCambio('Registro equivocado', id);
        Storage.prototype.setItem = original;
        const conservadas = deudas.length;
        const corregido = deshacerUltimoCambio('Registro equivocado', id);
        return { guardado, sinMotivo, fallo, conservadas, corregido, restantes: deudas.length };
    }), { guardado: true, sinMotivo: false, fallo: false, conservadas: 2, corregido: true, restantes: 1 });
});

test('otra pestaña no sobrescribe un apartado más reciente', async t => {
    const { page } = await abrir(t);
    const otra = await page.context().newPage();
    await otra.goto(url);
    await page.evaluate(() => registrarApartadoConNomina('deuda', 'd1', '50'));
    assert.equal(await otra.evaluate(() => guardar()), false);
    assert.equal(await otra.evaluate(() => reinicioDetectado), true);
    await otra.reload();
    assert.equal(await otra.evaluate(() => calcularReservaDeuda(deudas[0])), 5000);
});


async function abrirGastosPrueba(t) {
    const resultado = await abrir(t);
    await resultado.page.evaluate(() => {
        const datos = construirPaquete();
        datos.nominas = [{ version: 1, id: "n1", referencia: "Pago básico", periodo: "semanal",
            montoCentavos: 200000, reparto: repartirNomina(200000, copiarCategoriasIniciales()) }];
        if (!aplicarDatos(datos) || !guardar()) throw new Error("Preparación de gastos inválida");
        mostrarDeudas();
        campoNominaOrigen.value = "n1";
        actualizarCategoriasOrigen();
        campoCategoriaOrigen.value = "basicos";
    });
    return resultado;
}

test('gastos: formulario, suma inmediata por categoría y persistencia', async t => {
    const { page, errors } = await abrirGastosPrueba(t);
    await page.setViewportSize({ width: 390, height: 844 });
    await (await controlPrueba(page,"#abrir-gastos")).click();
    await (await controlPrueba(page,"#nombre-categoria-gasto")).fill("Comida");
    await (await controlPrueba(page,"#formulario-categoria-gasto button:not(.boton-select)")).click();
    await (await controlPrueba(page,"#gasto-concepto")).fill("Supermercado");
    await (await controlPrueba(page,"#gasto-monto")).fill("150");
    assert.match(await page.locator("#gasto-previa").textContent(), /950/);
    await (await controlPrueba(page,"#gasto-registrar")).click();
    assert.equal(await page.evaluate(() => resumenGastosNomina("n1").disponibleCentavos), 95000);
    assert.match(await page.locator("#gastos-por-categoria").textContent(), /Comida.*150/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.reload();
    assert.equal(await page.evaluate(() => gastosBasicos.length), 1);
    assert.equal(await page.evaluate(() => resumenGastosNomina("n1").gastadoCentavos), 15000);
    assert.deepEqual(errors, []);
});

test('gastos: categorías únicas, fechas válidas, importes positivos y límite exacto', async t => {
    const { page } = await abrirGastosPrueba(t);
    const result = await page.evaluate(() => {
        const categoria = agregarCategoriaGasto("Comida");
        const duplicada = agregarCategoriaGasto(" comida ");
        const base = { nominaId: "n1", subcategoriaId: categoriasGastos[0].id,
            concepto: "Prueba", fecha: "2026-11-22", monto: "1100" };
        const fecha = registrarGastoBasico({ ...base, fecha: "2026-02-30" });
        const negativo = registrarGastoBasico({ ...base, monto: "-1" });
        const exceso = registrarGastoBasico({ ...base, monto: "1100.01" });
        const exacto = registrarGastoBasico(base);
        const repetido = registrarGastoBasico({ ...base, monto: "0.01" });
        return { categoria, duplicada, fecha, negativo, exceso, exacto, repetido,
            disponible: resumenGastosNomina("n1").disponibleCentavos };
    });
    assert.deepEqual(result, { categoria: true, duplicada: false, fecha: false, negativo: false,
        exceso: false, exacto: true, repetido: false, disponible: 0 });
});

test('gastos: el porcentaje se toma de cada nómina sin mezclar pagos', async t => {
    const { page } = await abrirGastosPrueba(t);
    const result = await page.evaluate(() => {
        nominas.push({ version: 1, id: "n2", referencia: "Otro pago", periodo: "unico", montoCentavos: 100000,
            reparto: repartirNomina(100000, [
                { id: "basicos", nombre: "Gastos básicos", porcentaje: 20 },
                { id: "ahorro", nombre: "Ahorro", porcentaje: 80 }
            ]) });
        guardar();
        agregarCategoriaGasto("Transporte");
        registrarGastoBasico({ nominaId: "n2", subcategoriaId: categoriasGastos[0].id,
            concepto: "Viaje", fecha: "2026-11-22", monto: "50" });
        return { primerPago: resumenGastosNomina("n1").disponibleCentavos,
            segundoPago: resumenGastosNomina("n2").disponibleCentavos,
            asignado: resumenGastosNomina("n2").asignadoCentavos };
    });
    assert.deepEqual(result, { primerPago: 110000, segundoPago: 15000, asignado: 20000 });
});

test('gastos: no se duplica dinero entre reservas y compras, ni al corregir deudas', async t => {
    const { page } = await abrirGastosPrueba(t);
    const result = await page.evaluate(() => {
        agregarCategoriaGasto("Servicios");
        registrarApartadoConNomina("deuda", "d1", "100");
        const gasto = { nominaId: "n1", subcategoriaId: categoriasGastos[0].id,
            concepto: "Servicio", fecha: "2026-11-22", monto: "1000" };
        const exceso = registrarGastoBasico({ ...gasto, monto: "1000.01" });
        const exacto = registrarGastoBasico(gasto);
        const antes = resumenGastosNomina("n1").disponibleCentavos;
        const corregido = deshacerUltimoCambio("Apartado equivocado", ultimaCorreccionDisponible().id);
        const despues = resumenGastosNomina("n1").disponibleCentavos;
        const bloqueado = registrarApartadoConNomina("deuda", "d1", "100.01");
        return { exceso, exacto, antes, corregido, despues, bloqueado, gastos: gastosBasicos.length };
    });
    assert.deepEqual(result, { exceso: false, exacto: true, antes: 0, corregido: true, despues: 10000, bloqueado: false, gastos: 1 });
});

test('gastos: anulación con motivo y fallo al guardar conservan saldos', async t => {
    const { page } = await abrirGastosPrueba(t);
    const result = await page.evaluate(() => {
        agregarCategoriaGasto("Renta");
        const gasto = { nominaId: "n1", subcategoriaId: categoriasGastos[0].id,
            concepto: "Pago", fecha: "2026-11-22", monto: "100" };
        registrarGastoBasico(gasto);
        const id = gastosBasicos[0].id;
        const original = Storage.prototype.setItem;
        Storage.prototype.setItem = () => { throw new Error("Sin espacio"); };
        const fallido = registrarGastoBasico(gasto);
        const anulacionFallida = anularGastoBasico(id, "Error");
        Storage.prototype.setItem = original;
        const sinMotivo = anularGastoBasico(id, " ");
        const antes = resumenGastosNomina("n1").disponibleCentavos;
        const anulada = anularGastoBasico(id, "Error");
        const repetida = anularGastoBasico(id, "Otra vez");
        return { fallido, anulacionFallida, sinMotivo, antes, anulada, repetida,
            despues: resumenGastosNomina("n1").disponibleCentavos, registros: gastosBasicos.length };
    });
    assert.deepEqual(result, { fallido: false, anulacionFallida: false, sinMotivo: false, antes: 100000,
        anulada: true, repetida: false, despues: 110000, registros: 1 });
});

test('gastos: importación corrupta, copias antiguas y restablecimiento', async t => {
    const { page } = await abrirGastosPrueba(t);
    const result = await page.evaluate(() => {
        agregarCategoriaGasto("Comida");
        registrarGastoBasico({ nominaId: "n1", subcategoriaId: categoriasGastos[0].id,
            concepto: "Comida", fecha: "2026-11-22", monto: "150" });
        const paquete = copiar(construirPaquete());
        const corrupto = copiar(paquete);
        corrupto.gastosBasicos[0].montoCentavos = 110001;
        const rechazado = !aplicarDatos(corrupto);
        const intacto = gastosBasicos[0].montoCentavos === 15000;
        const restaurado = aplicarDatos(paquete);
        delete paquete.gastosBasicos;
        delete paquete.categoriasGastos;
        const antigua = aplicarDatos(paquete);
        const vacios = gastosBasicos.length === 0 && categoriasGastos.length === 0;
        const inicial = crearDatosIniciales();
        return { rechazado, intacto, restaurado, antigua, vacios,
            reinicio: inicial.gastosBasicos.length === 0 && inicial.categoriasGastos.length === 0 };
    });
    assert.deepEqual(result, { rechazado: true, intacto: true, restaurado: true, antigua: true, vacios: true, reinicio: true });
});


test('categorías: renombrar, archivar y reactivar conservan gastos e identidad', async t => {
    const { page } = await abrirGastosPrueba(t);
    assert.deepEqual(await page.evaluate(() => {
        agregarCategoriaGasto("Comida");
        const id = categoriasGastos[0].id;
        const datos = { nominaId: "n1", subcategoriaId: id, concepto: "Compra", fecha: "2026-11-22", monto: "100" };
        registrarGastoBasico(datos);
        const renombrada = renombrarCategoriaGasto(id, "Supermercado");
        const archivada = archivarCategoriaGasto(id, true);
        const bloqueado = registrarGastoBasico(datos);
        const saldoArchivada = resumenGastosNomina("n1").disponibleCentavos;
        const reactivada = archivarCategoriaGasto(id, false);
        const nuevo = registrarGastoBasico(datos);
        return { renombrada, archivada, bloqueado, saldoArchivada, reactivada, nuevo,
            nombre: categoriasGastos[0].nombre, identidad: gastosBasicos.every(g => g.subcategoriaId === id) };
    }), { renombrada: true, archivada: true, bloqueado: false, saldoArchivada: 100000,
        reactivada: true, nuevo: true, nombre: "Supermercado", identidad: true });
    await page.reload();
    assert.equal(await page.evaluate(() => categoriasGastos[0].nombre), "Supermercado");
    assert.equal(await page.evaluate(() => gastosBasicos.length), 2);
});

test('categorías: nombres únicos por presupuesto y rechazo de cambios inválidos', async t => {
    const { page } = await abrirGastosPrueba(t);
    assert.deepEqual(await page.evaluate(() => {
        const basicos = agregarCategoriaGasto("Compras");
        const ocio = agregarCategoriaGasto("Compras", "ocio");
        const duplicada = agregarCategoriaGasto(" compras ", "ocio");
        agregarCategoriaGasto("Comida");
        const renombrarDuplicada = renombrarCategoriaGasto(categoriasGastos.at(-1).id, "Compras");
        const vacia = renombrarCategoriaGasto(categoriasGastos[0].id, " ");
        const ahorro = agregarCategoriaGasto("Aportación", "ahorro");
        return { basicos, ocio, duplicada, renombrarDuplicada, vacia, ahorro };
    }), { basicos: true, ocio: true, duplicada: false, renombrarDuplicada: false, vacia: false, ahorro: false });
});

test('gastos: ocio respeta su saldo sin descontar básicos y rechaza categorías cruzadas', async t => {
    const { page } = await abrirGastosPrueba(t);
    assert.deepEqual(await page.evaluate(() => {
        agregarCategoriaGasto("Salidas", "ocio");
        const id = categoriasGastos[0].id;
        const datos = { nominaId: "n1", categoriaId: "ocio", subcategoriaId: id,
            concepto: "Cine", fecha: "2026-11-22", monto: "60" };
        const registrado = registrarGastoBasico(datos);
        const cruzado = registrarGastoBasico({ ...datos, categoriaId: "basicos" });
        const exceso = registrarGastoBasico({ ...datos, monto: "40.01" });
        const copia = copiar(construirPaquete());
        copia.gastosBasicos[0].categoriaId = "basicos";
        const importacion = aplicarDatos(copia);
        return { registrado, cruzado, exceso, importacion,
            basicos: resumenGastosNomina("n1").disponibleCentavos,
            ocio: resumenGastosNomina("n1", "ocio").disponibleCentavos };
    }), { registrado: true, cruzado: false, exceso: false, importacion: false, basicos: 110000, ocio: 4000 });
});

test('categorías: migración de versión anterior y guardado fallido', async t => {
    const { page } = await abrirGastosPrueba(t);
    assert.deepEqual(await page.evaluate(() => {
        agregarCategoriaGasto("Comida");
        registrarGastoBasico({ nominaId: "n1", subcategoriaId: categoriasGastos[0].id,
            concepto: "Compra", fecha: "2026-11-22", monto: "10" });
        const antigua = copiar(construirPaquete());
        delete antigua.categoriasGastos[0].categoriaId;
        delete antigua.categoriasGastos[0].archivada;
        const migrada = aplicarDatos(antigua);
        const id = categoriasGastos[0].id;
        const original = Storage.prototype.setItem;
        Storage.prototype.setItem = () => { throw new Error("Sin espacio"); };
        const nombre = renombrarCategoriaGasto(id, "Otro");
        const archivo = archivarCategoriaGasto(id, true);
        Storage.prototype.setItem = original;
        return { migrada, nombre, archivo, actual: categoriasGastos[0].nombre,
            presupuesto: categoriasGastos[0].categoriaId, archivada: categoriasGastos[0].archivada,
            total: resumenGastosNomina("n1").gastadoCentavos };
    }), { migrada: true, nombre: false, archivo: false, actual: "Comida", presupuesto: "basicos", archivada: false, total: 1000 });
});

test('gastos: interfaz móvil de ocio y categoría archivada', async t => {
    const { page, errors } = await abrirGastosPrueba(t);
    await page.setViewportSize({ width: 390, height: 844 });
    await (await controlPrueba(page,"#abrir-gastos")).click();
    await (await controlPrueba(page,"#gasto-origen")).selectOption("ocio");
    await (await controlPrueba(page,"#nombre-categoria-gasto")).fill("Cine");
    await (await controlPrueba(page,"#formulario-categoria-gasto button:not(.boton-select)")).click();
    await (await controlPrueba(page,"#gasto-concepto")).fill("Entrada");
    await (await controlPrueba(page,"#gasto-monto")).fill("50");
    await (await controlPrueba(page,"#gasto-registrar")).click();
    await page.getByRole("button", { name: "Archivar categoría: Cine", exact: true }).click();
    assert.equal(await page.locator("#gasto-categoria option").count(), 1);
    assert.match(await page.locator("#gastos-por-categoria").textContent(), /Archivada.*50/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.getByRole("button", { name: "Reactivar categoría: Cine", exact: true }).click();
    await (await controlPrueba(page,"#gastos-por-categoria summary")).click();
    await (await controlPrueba(page,"#gastos-por-categoria input")).fill("Películas");
    await page.getByRole("button", { name: "Guardar nombre", exact: true }).click();
    assert.match(await page.locator("#historial-gastos").textContent(), /Películas/);
    assert.deepEqual(errors, []);
});


test('ahorro: origen, límites y retiros sin liberar la nómina', async t => {
    const { page } = await abrirGastosPrueba(t);
    assert.deepEqual(await page.evaluate(() => {
        const sinOrigen = registrarAhorroVinculado("aportacion", "Prueba", "10", "");
        const aporte = registrarAhorroVinculado("aportacion", "Ahorro", "200", "n1");
        const disponible = calcularDisponibleCategoria(nominas[0], "ahorro", obtenerCompromisosNomina()).disponibleCentavos;
        const exceso = registrarAhorroVinculado("aportacion", "Exceso", "100.01", "n1");
        const retiro = registrarAhorroVinculado("retiro", "Uso personal", "50", "");
        const despues = calcularDisponibleCategoria(nominas[0], "ahorro", obtenerCompromisosNomina()).disponibleCentavos;
        return { sinOrigen, aporte, disponible, exceso, retiro, despues, saldo: calcularSaldoAhorro(movimientosAhorros) };
    }), { sinOrigen: false, aporte: true, disponible: 10000, exceso: false, retiro: true, despues: 10000, saldo: 15000 });
    await page.reload();
    assert.equal(await page.evaluate(() => movimientosAhorros[0].origenNomina.nominaId), "n1");
});

test('ahorro: anulación conserva cronología y permite corregir retiro primero', async t => {
    const { page } = await abrirGastosPrueba(t);
    assert.deepEqual(await page.evaluate(() => {
        registrarAhorroVinculado("aportacion", "Prueba", "100", "n1");
        registrarAhorroVinculado("retiro", "Uso", "50", "");
        const aporte = movimientosAhorros[0].id, retiro = movimientosAhorros[1].id;
        const bloqueada = anularMovimientoAhorro(aporte, "Importe equivocado");
        const corregidoRetiro = anularMovimientoAhorro(retiro, "Retiro equivocado");
        const corregidoAporte = anularMovimientoAhorro(aporte, "Importe equivocado");
        const repetida = anularMovimientoAhorro(aporte, "Otra vez");
        return { bloqueada, corregidoRetiro, corregidoAporte, repetida,
            saldo: calcularSaldoAhorro(movimientosAhorros), historial: movimientosAhorros.length,
            disponible: calcularDisponibleCategoria(nominas[0], "ahorro", obtenerCompromisosNomina()).disponibleCentavos };
    }), { bloqueada: false, corregidoRetiro: true, corregidoAporte: true, repetida: false, saldo: 0, historial: 2, disponible: 30000 });
});

test('ahorro: apartados y ahorro comparten disponibilidad y fallos no alteran datos', async t => {
    const { page } = await abrirGastosPrueba(t);
    assert.deepEqual(await page.evaluate(() => {
        campoCategoriaOrigen.value = "ahorro";
        registrarApartadoConNomina("deuda", "d1", "100");
        const exceso = registrarAhorroVinculado("aportacion", "Prueba", "200.01", "n1");
        const aporte = registrarAhorroVinculado("aportacion", "Prueba", "200", "n1");
        const original = Storage.prototype.setItem;
        Storage.prototype.setItem = () => { throw new Error("Sin espacio"); };
        const fallido = registrarAhorroVinculado("retiro", "Uso", "10", "");
        Storage.prototype.setItem = original;
        return { exceso, aporte, fallido, saldo: calcularSaldoAhorro(movimientosAhorros), cantidad: movimientosAhorros.length };
    }), { exceso: false, aporte: true, fallido: false, saldo: 20000, cantidad: 1 });
});

test('ajustes: objetivos respetan reservas y conservan motivo al recargar', async t => {
    const { page } = await abrirGastosPrueba(t);
    assert.deepEqual(await page.evaluate(() => {
        registrarApartadoConNomina("deuda", "d1", "50");
        const menor = ajustarObjetivoDeuda("d1", "49", "Saldo actualizado");
        const mayor = ajustarObjetivoDeuda("d1", "200", "Intereses");
        const motivo = historialCorrecciones.at(-1).motivo;
        return { menor, mayor, motivo, objetivo: deudas[0].objetivoCentavos, reserva: calcularReservaDeuda(deudas[0]) };
    }), { menor: false, mayor: true, motivo: "Intereses", objetivo: 20000, reserva: 5000 });
    await page.reload();
    assert.equal(await page.evaluate(() => guardadoHabilitado), true);
});

test('ajustes: corrección selectiva y anulación de apartado preservan historial', async t => {
    const { page } = await abrirGastosPrueba(t);
    assert.deepEqual(await page.evaluate(() => {
        registrarApartadoConNomina("deuda", "d1", "20");
        registrarApartadoConNomina("deuda", "d1", "30");
        const primero = deudas[0].aportacionesNomina[0].id;
        const corregido = corregirApartadoConcreto(primero, "40", "Importe correcto");
        const total = calcularReservaDeuda(deudas[0]);
        const anulado = corregirApartadoConcreto(primero, "0", "No correspondía");
        const original = historialCorrecciones.some(e => e.antes.deudas.some(d =>
            d.aportacionesNomina.some(m => m.id === primero && m.montoCentavos === 2000)));
        return { corregido, total, anulado, original, final: calcularReservaDeuda(deudas[0]) };
    }), { corregido: true, total: 7000, anulado: true, original: true, final: 3000 });
    await page.reload();
    assert.equal(await page.evaluate(() => guardadoHabilitado), true);
});

test('ajustes: protección de fondos distribuidos y pagos confirmados', async t => {
    const { page } = await abrir(t, true);
    assert.deepEqual(await page.evaluate(() => {
        registrarApartadoGrupo("g1", "100");
        const id = gruposDeudas[0].movimientosFondo[0].origenNomina.id;
        const menor = ajustarObjetivoDeuda("d1", "99", "Cambio");
        distribuirFondoGrupo("g1");
        const bloqueado = corregirApartadoConcreto(id, "50", "Error");
        liquidarDeuda("d1");
        const pagada = ajustarObjetivoDeuda("d1", "200", "Cambio");
        return { menor, bloqueado, pagada };
    }), { menor: false, bloqueado: false, pagada: false });
});

test('ahorro: copias antiguas, origen corrupto y formulario móvil', async t => {
    const { page, errors } = await abrirGastosPrueba(t);
    await page.setViewportSize({ width: 390, height: 844 });
    await clickRutaPrueba(page, "boton-ahorro");
    await (await controlPrueba(page,"#ahorro-nomina")).selectOption("n1");
    await (await controlPrueba(page,"#concepto-ahorro")).fill("Fondo personal");
    await (await controlPrueba(page,"#monto-ahorro")).fill("100");
    await (await controlPrueba(page,"#formulario-ahorro button:not(.boton-select)")).click();
    assert.equal(await page.evaluate(() => calcularSaldoAhorro(movimientosAhorros)), 10000);
    assert.deepEqual(await page.evaluate(() => {
        const copia = copiar(construirPaquete());
        copia.movimientosAhorros[0].origenNomina.nominaId = "inexistente";
        const rechazada = !aplicarDatos(copia);
        copia.movimientosAhorros = [{ tipo: "aportacion", concepto: "Anterior", montoCentavos: 5000 }];
        const antigua = aplicarDatos(copia);
        return { rechazada, antigua, saldo: calcularSaldoAhorro(movimientosAhorros) };
    }), { rechazada: true, antigua: true, saldo: 5000 });
    assert.deepEqual(errors, []);
});


test('grupos: renombrar preserva pagos e identidad; nombres duplicados rechazados', async t => {
    const { page } = await abrir(t);
    assert.deepEqual(await page.evaluate(() => {
        registrarApartadoConNomina("deuda", "d1", "100");
        liquidarDeuda("d1");
        const renombrado = renombrarGrupoDeudas("g1", "Compras personales");
        const vacio = renombrarGrupoDeudas("g1", " ");
        gruposDeudas.push({ id: "g2", nombre: "Otro", modalidad: "individual", movimientosFondo: [] });
        guardar();
        const duplicado = renombrarGrupoDeudas("g1", " otro ");
        return { renombrado, vacio, duplicado, grupo: deudas[0].grupoId, pagada: deudas[0].liquidada };
    }), { renombrado: true, vacio: false, duplicado: false, grupo: "g1", pagada: true });
    await page.reload();
    assert.equal(await page.evaluate(() => gruposDeudas[0].nombre), "Compras personales");
    assert.equal(await page.evaluate(() => guardadoHabilitado), true);
});

test('grupos: mover apartados individuales conserva saldos y eliminar vacío mantiene historial', async t => {
    const { page } = await abrir(t);
    assert.deepEqual(await page.evaluate(() => {
        registrarApartadoConNomina("deuda", "d1", "50");
        gruposDeudas.push({ id: "g2", nombre: "Destino", modalidad: "individual", movimientosFondo: [] });
        guardar();
        const movida = trasladarDeudaGrupo("d1", "g2");
        const eliminado = eliminarGrupoVacio("g1");
        const ocupado = eliminarGrupoVacio("g2");
        const historial = historialCorrecciones.at(-1).antes.gruposDeudas.some(g => g.id === "g1");
        return { movida, eliminado, ocupado, historial, reserva: calcularReservaDeuda(deudas[0]),
            disponible: calcularDisponibleCategoria(nominas[0], "deudas", obtenerCompromisosNomina()).disponibleCentavos };
    }), { movida: true, eliminado: true, ocupado: false, historial: true, reserva: 5000, disponible: 95000 });
    await page.reload();
    assert.equal(await page.evaluate(() => guardadoHabilitado), true);
    assert.equal(await page.evaluate(() => deudas[0].grupoId), "g2");
});

test('grupos: fondos y transferencias bloquean reorganización sin borrar movimientos', async t => {
    const { page } = await abrir(t, true);
    assert.deepEqual(await page.evaluate(() => {
        registrarApartadoGrupo("g1", "50");
        const conFondo = trasladarDeudaGrupo("d1", null);
        cambiarModalidadGrupo("g1", "individual");
        const conTransferencias = trasladarDeudaGrupo("d1", null);
        const borrar = eliminarGrupoVacio("g1");
        return { conFondo, conTransferencias, borrar, referencias: deudas[0].transferencias.length };
    }), { conFondo: false, conTransferencias: false, borrar: false, referencias: 1 });
});

test('grupos: fallo de guardado mantiene nombre y grupo anteriores', async t => {
    const { page } = await abrir(t);
    assert.deepEqual(await page.evaluate(() => {
        const nombre = gruposDeudas[0].nombre;
        const original = Storage.prototype.setItem;
        Storage.prototype.setItem = () => { throw new Error("Sin espacio"); };
        const renombrado = renombrarGrupoDeudas("g1", "Nuevo");
        const traslado = trasladarDeudaGrupo("d1", null);
        Storage.prototype.setItem = original;
        return { renombrado, traslado, intacto: gruposDeudas[0].nombre === nombre, grupo: deudas[0].grupoId };
    }), { renombrado: false, traslado: false, intacto: true, grupo: "g1" });
});

test('resumen: nóminas, gastos, ahorro y deudas concilian sin contar dos veces', async t => {
    const { page } = await abrirGastosPrueba(t);
    assert.deepEqual(await page.evaluate(() => {
        agregarCategoriaGasto("Comida");
        registrarGastoBasico({ nominaId: "n1", subcategoriaId: categoriasGastos[0].id,
            concepto: "Compra", fecha: "2026-11-22", monto: "150" });
        registrarAhorroVinculado("aportacion", "Ahorro", "200", "n1");
        registrarAhorroVinculado("retiro", "Uso personal", "50", "");
        campoCategoriaOrigen.value = "deudas";
        registrarApartadoConNomina("deuda", "d1", "100");
        liquidarDeuda("d1");
        const r = calcularResumenFinanciero();
        return { ingresos: r.ingresos, gastos: r.gastos, ahorro: r.ahorroDestinado,
            deudas: r.destinadoDeudas, libre: r.disponible, ahorroActual: r.ahorroActual,
            reservas: r.reservasActuales, pagado: r.pagadoDeudas, pendiente: r.deudaPendiente };
    }), { ingresos: 200000, gastos: 15000, ahorro: 20000, deudas: 10000, libre: 155000,
        ahorroActual: 15000, reservas: 0, pagado: 10000, pendiente: 0 });
});

test('resumen: distribuir y transferir no duplica las reservas del grupo', async t => {
    const { page } = await abrir(t, true);
    assert.deepEqual(await page.evaluate(() => {
        registrarApartadoGrupo("g1", "100");
        const antes = calcularResumenFinanciero();
        distribuirFondoGrupo("g1");
        const despues = calcularResumenFinanciero();
        liquidarDeuda("d1");
        const pagado = calcularResumenFinanciero();
        return { antes: antes.reservasActuales, despues: despues.reservasActuales,
            destinado: despues.destinadoDeudas, libre: despues.disponible,
            pagado: pagado.pagadoDeudas, reservaFinal: pagado.reservasActuales };
    }), { antes: 10000, despues: 10000, destinado: 10000, libre: 90000, pagado: 10000, reservaFinal: 0 });
});

test('resumen: datos antiguos separados, filtro por nómina y exceso numérico', async t => {
    const { page } = await abrir(t);
    assert.deepEqual(await page.evaluate(() => {
        movimientosAhorros = [{ tipo: "aportacion", concepto: "Anterior", montoCentavos: 5000 }];
        deudas[0].aportaciones.push(2000);
        guardar();
        nominas.push({ version: 1, id: "n2", referencia: "Segundo", periodo: "unico",
            montoCentavos: 50000, reparto: [{ id: "ocio", nombre: "Ocio", porcentaje: 100, montoCentavos: 50000 }] });
        guardar();
        const r = calcularResumenFinanciero("n2");
        let rechazado = false;
        try { sumarCentavosResumen([Number.MAX_SAFE_INTEGER, 1]); } catch { rechazado = true; }
        return { ingresos: r.ingresos, libre: r.disponible, ahorro: r.ahorroDestinado,
            actual: r.ahorroActual, reservas: r.reservasActuales, rechazado };
    }), { ingresos: 50000, libre: 50000, ahorro: 0, actual: 5000, reservas: 2000, rechazado: true });
});

test('grupos y resumen: controles móviles y actualización visible', async t => {
    const { page, errors } = await abrir(t);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.match(await page.locator("#resumen-ingresos").textContent(), /1,000/);
    await clickRutaPrueba(page, "boton-deudas");
    await (await controlPrueba(page,".administrador-grupos summary")).click();
    await (await controlPrueba(page,"#administrar-grupo")).selectOption("g1");
    await (await controlPrueba(page,"#administrar-nombre")).fill("Grupo personal");
    await (await controlPrueba(page,"#formulario-renombrar-grupo button:not(.boton-select)")).click();
    await (await controlPrueba(page,"#trasladar-deuda")).selectOption("d1");
    await (await controlPrueba(page,"#trasladar-destino")).selectOption("");
    await (await controlPrueba(page,"#confirmar-traslado")).click();
    await (await controlPrueba(page,"#eliminar-grupo-vacio")).click();
    await page.getByRole("button",{name:"Sí",exact:true}).click();
    assert.equal(await page.evaluate(() => gruposDeudas.length), 0);
    await clickRutaPrueba(page, "boton-reparto");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    assert.deepEqual(errors, []);
});


test('diseño: navegación y formularios sin desborde en móvil, tableta y escritorio', async t => {
    const { page, errors } = await abrirGastosPrueba(t);
    for (const width of [320, 390, 768, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        for (const id of ["boton-reparto", "boton-ahorro", "boton-deudas"]) {
            await clickRutaPrueba(page, id);
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false,
                "No debe desbordar a " + width + " en " + id);
            const alto = await page.locator("#" + id).evaluate(el => el.getBoundingClientRect().height);
            assert.ok(alto >= 44, "Navegación táctil");
        }
        await clickRutaPrueba(page, "boton-reparto");
        await (await controlPrueba(page,"#abrir-gastos")).click();
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
        await (await controlPrueba(page,"#volver-gastos")).click();
    }
    assert.deepEqual(errors, []);
});

test('diseño: acceso al ingreso, gráfico real y borrado protegido por desplegable', async t => {
    const { page, errors } = await abrirGastosPrueba(t);
    await (await controlPrueba(page,"#ir-a-ingreso")).click();
    assert.equal(await page.evaluate(() => document.activeElement.id), "referencia-nomina");
    await page.evaluate(() => {
        agregarCategoriaGasto("Comida");
        registrarGastoBasico({ nominaId: "n1", subcategoriaId: categoriasGastos[0].id,
            concepto: "Compra", fecha: "2026-11-22", monto: "100" });
    });
    await page.waitForFunction(() => document.querySelector("#texto-distribucion").textContent.includes("Gastos 5%"));
    assert.match(await page.locator("#barra-distribucion").getAttribute("aria-label"), /Gastos:.*100/);
    assert.equal(await page.locator(".zona-borrado").getAttribute("open"), null);
    assert.equal(await page.locator("#confirmar-borrado").isVisible(), false);
    const ids = await page.evaluate(() => {
        const ids = [...document.querySelectorAll("[id]")].map(e => e.id);
        return ids.length === new Set(ids).size;
    });
    assert.equal(ids, true);
    assert.deepEqual(errors, []);
});

test('diseño: importes largos, historial y teclado sin perder contenido', async t => {
    const { page } = await abrirGastosPrueba(t);
    await page.setViewportSize({ width: 320, height: 900 });
    await page.evaluate(() => {
        nominas[0].referencia = "Una nómina con un nombre especialmente largo para comprobar la lectura en el celular";
        mostrarHistorialNominas();
        mostrarResumenFinanciero();
    });
    await (await controlPrueba(page,"#historial-nominas summary")).click();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await clickRutaPrueba(page, "boton-reparto");
    await (await controlPrueba(page,"#resumen-financiero > details")).nth(1).locator("summary").click();
    const tabla = page.locator("#resumen-financiero .tabla-scroll");
    await tabla.focus();
    assert.equal(await tabla.getAttribute("tabindex"), "0");
    assert.equal(await tabla.getAttribute("role"), "region");
});

test('móvil: atrás, adelante y enlace directo conservan el borrador', async t => {
    const { page, errors } = await abrir(t);
    await (await controlPrueba(page,'#referencia-nomina')).fill('Pendiente');
    await clickRutaPrueba(page, "boton-ahorro");
    await clickRutaPrueba(page, "boton-deudas");
    await page.goBack();
    assert.equal(await page.locator('#vista-ahorro').isVisible(), true);
    await page.goBack();
    assert.equal(await page.locator('#referencia-nomina').inputValue(), 'Pendiente');
    await page.goForward();
    assert.equal(await page.locator('#vista-ahorro').isVisible(), true);
    await page.reload();
    assert.equal(await page.locator('#vista-ahorro').isVisible(), true);
    assert.equal(await page.locator('#boton-ahorro').getAttribute('aria-current'), 'page');
    assert.equal(await page.evaluate(() => nominas.length), 1);
    assert.deepEqual(errors, []);
});

test('móvil: criterio de teclado distingue zoom, escritorio y cambios pequeños', async t => {
    const { page } = await abrir(t);
    const values = await page.evaluate(() => {
        const base = { tactil: true, editable: true, escala: 1, alturaBase: 850, alturaVisible: 450 };
        return [base, {...base, escala: 2}, {...base, tactil: false},
            {...base, editable: false}, {...base, alturaVisible: 800}].map(tecladoMovilVisible);
    });
    assert.deepEqual(values, [true, false, false, false, false]);
});

test('móvil: pantalla táctil, reducción simulada por teclado y recuperación', async t => {
    const context = await browser.newContext({ viewport: { width: 390, height: 850 }, isMobile: true, hasTouch: true });
    t.after(() => context.close());
    const page = await context.newPage();
    await page.goto(url);
    await page.locator('#referencia-nomina').focus();
    await page.setViewportSize({ width: 390, height: 450 });
    await page.waitForFunction(() => document.body.classList.contains('teclado-visible'));
    assert.equal(await page.locator('.navegacion-vistas').isVisible(), false);
    await page.setViewportSize({ width: 390, height: 850 });
    await page.waitForFunction(() => !document.body.classList.contains('teclado-visible'));
    assert.equal(await page.locator('#abrir-navegacion').isVisible(), true);
    assert.ok(await page.locator('#referencia-nomina').evaluate(el => parseFloat(getComputedStyle(el).fontSize) >= 16));
});

test('móvil: texto ampliado y orientación horizontal no desbordan', async t => {
    const { page, errors } = await abrirGastosPrueba(t);
    await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
    for (const size of [{ width: 320, height: 850 }, { width: 850, height: 390 }]) {
        await page.setViewportSize(size);
        for (const id of ['boton-reparto', 'boton-ahorro', 'boton-deudas']) {
            await clickRutaPrueba(page, id);
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, id + ' a ' + size.width);
        }
    }
    assert.deepEqual(errors, []);
});

test('ingreso: fallo de almacenamiento conserva campos y permite reintento único', async t => {
    const { page } = await abrir(t);
    await (await controlPrueba(page,'#referencia-nomina')).fill('Ingreso nuevo');
    await (await controlPrueba(page,'#neto-nomina')).fill('1200');
    await (await controlPrueba(page,'#periodo-nomina')).selectOption('semanal');
    await page.evaluate(() => {
        window.guardarOriginalPrueba = Storage.prototype.setItem;
        Storage.prototype.setItem = () => { throw new DOMException('Sin espacio', 'QuotaExceededError'); };
    });
    await (await controlPrueba(page,'#confirmar-nomina')).click();
    assert.equal(await page.evaluate(() => nominas.length), 1);
    assert.equal(await page.locator('#referencia-nomina').inputValue(), 'Ingreso nuevo');
    assert.equal(await page.locator('#neto-nomina').inputValue(), '1200');
    assert.match(await page.locator('#mensaje-nomina').textContent(), /campos se conservan/);
    await page.evaluate(() => { Storage.prototype.setItem = window.guardarOriginalPrueba; });
    await (await controlPrueba(page,'#confirmar-nomina')).click();
    assert.equal(await page.evaluate(() => nominas.length), 2);
    await page.reload();
    assert.equal(await page.evaluate(() => nominas.filter(n => n.referencia === 'Ingreso nuevo').length), 1);
});

test('avanzadas: corregir fondo distribuido, conservar historial y deshacer la corrección', async t => {
    const { page, errors } = await abrir(t, true);
    assert.deepEqual(await page.evaluate(() => {
        registrarApartadoGrupo('g1', '100'); distribuirFondoGrupo('g1');
        const id = obtenerApartadosNomina()[0].id;
        const plan = prepararCorreccionAvanzada(id, '60');
        const previo = JSON.stringify(construirPaquete());
        const pasos = plan.afectados.length;
        const previewNoMuta = previo === JSON.stringify(construirPaquete());
        const ok = aplicarCorreccionAvanzada(plan, 'Importe capturado de más');
        const fondo = resumirFondoGrupo(gruposDeudas[0]).fondoCentavos;
        const libre = calcularResumenFinanciero().disponible;
        const reserva = calcularReservaDeuda(deudas[0]);
        const historial = historialCorrecciones.length;
        const reversible = deshacerUltimoCambio('Recuperar distribución', ultimaCorreccionDisponible().id);
        return { pasos, previewNoMuta, ok, fondo, libre, reserva, historial, reversible,
            recuperado: calcularReservaDeuda(deudas[0]) };
    }), { pasos: 1, previewNoMuta: true, ok: true, fondo: 6000, libre: 94000, reserva: 0,
        historial: 3, reversible: true, recuperado: 10000 });
    await page.reload();
    assert.equal(await page.evaluate(() => guardadoHabilitado), true);
    assert.deepEqual(errors, []);
});

test('avanzadas: transferencia y cambios posteriores visibles, anulación sin duplicar saldo', async t => {
    const { page } = await abrir(t);
    assert.deepEqual(await page.evaluate(() => {
        registrarApartadoConNomina('deuda', 'd1', '50');
        const id = obtenerApartadosNomina()[0].id;
        cambiarModalidadGrupo('g1', 'grupo');
        const siguiente = capturarEstadoDeudas();
        siguiente.gruposDeudas[0].nombre = 'Nombre posterior';
        guardarAjusteDeudas(siguiente, 'Renombrar después');
        const plan = prepararCorreccionAvanzada(id, '0');
        const ok = aplicarCorreccionAvanzada(plan, 'Anulación solicitada');
        return { pasos: plan.afectados.length, ok, modalidad: gruposDeudas[0].modalidad,
            transferencias: deudas[0].transferencias.length, origenes: obtenerApartadosNomina().length,
            libre: calcularResumenFinanciero().disponible, nombre: gruposDeudas[0].nombre };
    }), { pasos: 2, ok: true, modalidad: 'individual', transferencias: 0, origenes: 0,
        libre: 100000, nombre: 'Grupo de prueba' });
});

test('avanzadas: pago confirmado e historial ausente impiden reconstrucción', async t => {
    const { page } = await abrir(t, true);
    assert.deepEqual(await page.evaluate(() => {
        registrarApartadoGrupo('g1', '100'); distribuirFondoGrupo('g1');
        const id = obtenerApartadosNomina()[0].id;
        const antes = copiar(construirPaquete());
        liquidarDeuda('d1');
        let pago = false;
        try { prepararCorreccionAvanzada(id, '50'); } catch(e) { pago = /pago confirmado/.test(e.message); }
        antes.historialCorrecciones = [];
        aplicarDatos(antes); guardar();
        let antiguo = false;
        try { prepararCorreccionAvanzada(id, '50'); } catch { antiguo = true; }
        return { pago, antiguo };
    }), { pago: true, antiguo: true });
});

test('avanzadas: plan desactualizado y fallo de guardado no alteran registros', async t => {
    const { page } = await abrir(t, true);
    assert.deepEqual(await page.evaluate(() => {
        registrarApartadoGrupo('g1', '100'); distribuirFondoGrupo('g1');
        const id = obtenerApartadosNomina()[0].id;
        const plan = prepararCorreccionAvanzada(id, '50');
        const otro = capturarEstadoDeudas(); otro.gruposDeudas[0].nombre = 'Modificado';
        guardarAjusteDeudas(otro, 'Cambio después de la vista previa');
        const obsoleto = aplicarCorreccionAvanzada(plan, 'No aplicar');
        const nuevo = prepararCorreccionAvanzada(id, '50');
        const antes = JSON.stringify(construirPaquete());
        const set = Storage.prototype.setItem;
        Storage.prototype.setItem = () => { throw new Error('Sin espacio'); };
        const fallo = aplicarCorreccionAvanzada(nuevo, 'Prueba');
        Storage.prototype.setItem = set;
        return { obsoleto, fallo, intacto: antes === JSON.stringify(construirPaquete()) };
    }), { obsoleto: false, fallo: false, intacto: true });
});

test('avanzadas: formulario exige vista previa y confirmación de todos los cambios', async t => {
    const { page } = await abrir(t, true);
    await page.evaluate(() => { registrarApartadoGrupo('g1', '100'); distribuirFondoGrupo('g1'); });
    await (await controlPrueba(page,'.correccion-avanzada > summary')).click();
    const id = await page.evaluate(() => obtenerApartadosNomina()[0].id);
    await (await controlPrueba(page,'#apartado-avanzado')).selectOption(id);
    await (await controlPrueba(page,'#importe-avanzado')).fill('75');
    await (await controlPrueba(page,'#preparar-avanzada')).click();
    assert.equal(await page.locator('#lista-avanzada li').count(), 1);
    await (await controlPrueba(page,'#motivo-avanzado')).fill('Corregir registro');
    await page.locator('#aceptar-avanzada').check();
    await (await controlPrueba(page,'#aplicar-avanzada')).click();
    assert.match(await page.locator('#mensaje-avanzada').textContent(), /Reconstrucción guardada/);
    await page.reload();
    assert.equal(await page.evaluate(() => resumirFondoGrupo(gruposDeudas[0]).fondoCentavos), 7500);
});

test('borrado: acceso visible y confirmación obligatoria sin eliminar por accidente', async t => {
    const { page } = await abrir(t);
    await (await controlPrueba(page,'#gestionar-datos')).click();
    assert.equal(await page.locator('#panel-borrado').getAttribute('open'), '');
    assert.match(await page.locator('#resumen-borrado').textContent(), /1 ingresos, 1 deudas/);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'titulo-borrado');
    const antes = await page.evaluate(() => localStorage.getItem(CLAVE_GUARDADO));
    await (await controlPrueba(page,'#formulario-borrado-total button:not(.boton-select)')).click();
    await page.getByRole('button', {name:'No',exact:true}).click();
    assert.equal(await page.evaluate(() => localStorage.getItem(CLAVE_GUARDADO)), antes);
    assert.equal(await page.locator('dialog').count(), 0);
});

test('borrado: elimina la clave y la memoria incluso si no permite escribir', async t => {
    const { page } = await abrir(t);
    assert.deepEqual(await page.evaluate(async () => {
        registrarApartadoConNomina('deuda', 'd1', '50');
        localStorage.setItem('otra-aplicacion', 'conservar');
        recargarTrasReinicio = () => {};
        Storage.prototype.setItem = () => { throw new Error('Cuota agotada'); };
        confirmarBorrado = async () => true;
        await restablecerTodosLosDatos(new Event('submit'));
        return { copia: localStorage.getItem(CLAVE_GUARDADO), otra: localStorage.getItem('otra-aplicacion'),
            nominas: nominas.length, deudas: deudas.length, historial: historialCorrecciones.length,
            extras: otrosIngresos.length, ahorro: movimientosAhorros.length, grupos: gruposDeudas.length,
            gastos: gastosBasicos.length, bloqueado: reinicioDetectado };
    }), { copia: null, otra: 'conservar', nominas: 0, deudas: 0, historial: 0, extras: 0,
        ahorro: 0, grupos: 0, gastos: 0, bloqueado: true });
});

test('borrado: una copia corrupta se elimina y los nuevos ingresos sí persisten', async t => {
    const { page } = await abrir(t);
    await page.evaluate(() => localStorage.setItem(CLAVE_GUARDADO, '{copia-dañada'));
    await page.reload();
    assert.equal(await page.evaluate(() => guardadoHabilitado), false);
    await (await controlPrueba(page,'#gestionar-datos')).click();
    assert.match(await page.locator('#resumen-borrado').textContent(), /no se puede recuperar/);
    await Promise.all([page.waitForEvent('load'), borrarTodoEnPrueba(page)]);
    assert.equal(await page.evaluate(() => guardadoHabilitado), true);
    assert.match(await page.locator('#aviso-datos-borrados').textContent(), /Datos anteriores eliminados/);
    assert.equal(await page.evaluate(() => otrosIngresos.length), 0);
    await (await controlPrueba(page,'#referencia-nomina')).fill('Mi primer ingreso nuevo');
    await (await controlPrueba(page,'#neto-nomina')).fill('2500');
    await (await controlPrueba(page,'#periodo-nomina')).selectOption('semanal');
    await (await controlPrueba(page,'#confirmar-nomina')).click();
    await page.reload();
    assert.deepEqual(await page.evaluate(() => ({ nombres: nominas.map(n => n.referencia),
        importe: nominas[0].montoCentavos, deudas: deudas.length, historial: historialCorrecciones.length })),
        { nombres: ['Mi primer ingreso nuevo'], importe: 250000, deudas: 0, historial: 0 });
});

test('borrado: un fallo al eliminar conserva los datos y permite reintentar', async t => {
    const { page } = await abrir(t);
    const antes = await page.evaluate(() => localStorage.getItem(CLAVE_GUARDADO));
    await page.evaluate(() => {
        window.removeOriginalPrueba = Storage.prototype.removeItem;
        Storage.prototype.removeItem = () => { throw new Error('Sin permiso'); };
    });
    await (await controlPrueba(page,'#gestionar-datos')).click();
    await borrarTodoEnPrueba(page);
    assert.match(await page.locator('#mensaje-borrado').textContent(), /No se pudo eliminar/);
    assert.equal(await page.evaluate(() => localStorage.getItem(CLAVE_GUARDADO)), antes);
    assert.equal(await page.evaluate(() => nominas.length), 1);
    assert.equal(await page.evaluate(() => reinicioDetectado), false);
    await page.evaluate(() => { Storage.prototype.removeItem = window.removeOriginalPrueba; });
    await Promise.all([page.waitForEvent('load'), borrarTodoEnPrueba(page)]);
    assert.equal(await page.evaluate(() => nominas.length), 0);
});

test('borrado: eliminación externa bloquea pestañas antiguas sin marca de reinicio', async t => {
    const { page } = await abrir(t);
    await page.evaluate(() => {
        const datos = JSON.parse(localStorage.getItem(CLAVE_GUARDADO));
        delete datos.reinicioId;
        localStorage.setItem(CLAVE_GUARDADO, JSON.stringify(datos));
    });
    await page.reload();
    const otra = await page.context().newPage();
    await otra.goto(url);
    await page.evaluate(() => localStorage.removeItem(CLAVE_GUARDADO));
    await otra.waitForFunction(() => reinicioDetectado);
    assert.equal(await otra.evaluate(() => guardar()), false);
    assert.equal(await otra.evaluate(() => localStorage.getItem(CLAVE_GUARDADO)), null);
});

test('borrado: vaciar almacenamiento desde otra pestaña tampoco restaura datos', async t => {
    const { page } = await abrir(t);
    const otra = await page.context().newPage();
    await otra.goto(url);
    await page.evaluate(() => localStorage.clear());
    await otra.waitForFunction(() => reinicioDetectado);
    assert.equal(await otra.evaluate(() => guardar()), false);
    await otra.reload();
    assert.equal(await otra.evaluate(() => nominas.length + deudas.length), 0);
    assert.equal(await otra.evaluate(() => guardadoHabilitado), true);
});

test('mejoras: copias antiguas no inventan fechas y las nuevas conservan versión 9', async t => {
    const { page } = await abrir(t);
    assert.deepEqual(await page.evaluate(() => {
        const viejo = copiar(construirPaquete()); delete viejo.mejoras;
        const ok = aplicarDatos(viejo) && guardar();
        const sinFecha = movimientosUnificados().find(m => m.tipo === 'ingreso').fecha;
        const invalida = { app: 'finanzas-personal', version: 8, datos: viejo };
        return { ok, sinFecha, metas: mejoras.metas.length, rechazada: !esCopiaValida(invalida),
            copia8: crearCopiaLocal().version };
    }), { ok: true, sinFecha: '', metas: 0, rechazada: true, copia8: 9 });
    await page.reload();
    assert.equal(await page.evaluate(() => guardadoHabilitado), true);
});

test('mejoras: ingreso nuevo con fecha, edición de importe y reparto, anulación conservada', async t => {
    const { page } = await abrir(t);
    const resultado = await page.evaluate(() => {
        editarIngreso('n1', { referencia: 'Corregido', monto: '1500', periodo: 'quincenal', fecha: '2026-11-01',
            reparto: [{ id:'basicos', nombre:'Básicos', porcentaje:60 }, { id:'ahorro', nombre:'Ahorro', porcentaje:40 }] }, 'Error de captura');
        const importe = nominas[0].montoCentavos;
        const fecha = fechaMovimiento('ingreso', 'n1');
        const reparto = nominas[0].reparto.map(c => c.montoCentavos);
        anularIngreso('n1', 'Registro de prueba');
        return { importe, fecha, reparto, activos: nominas.length, anulados: mejoras.ingresosAnulados.length,
            historial: mejoras.cambiosIngresos.length, saldo: calcularResumenFinanciero().ingresos,
            fila: movimientosUnificados().find(m => m.tipo === 'ingreso').estado };
    });
    assert.deepEqual(resultado, { importe:150000, fecha:'2026-11-01', reparto:[90000,60000], activos:0,
        anulados:1, historial:2, saldo:0, fila:'anulado' });
    await page.reload();
    assert.equal(await page.evaluate(() => mejoras.ingresosAnulados.length), 1);
    assert.equal(await page.evaluate(() => guardadoHabilitado), true);
});

test('mejoras: ingreso utilizado protege importes y permite referencia y fecha', async t => {
    const { page } = await abrir(t);
    assert.deepEqual(await page.evaluate(() => {
        registrarApartadoConNomina('deuda', 'd1', '50');
        const campos = { referencia:'Referencia corregida', monto:'1000', periodo:'semanal', fecha:'2026-11-02' };
        editarIngreso('n1', campos, 'Completar datos');
        let importe = false, anular = false;
        try { editarIngreso('n1', {...campos, monto:'2000'}, 'No permitido'); } catch { importe = true; }
        try { anularIngreso('n1', 'No permitido'); } catch { anular = true; }
        return { importe, anular, nombre:nominas[0].referencia, disponible:calcularResumenFinanciero().disponible,
            fecha:fechaMovimiento('ingreso', 'n1') };
    }), { importe:true, anular:true, nombre:'Referencia corregida', disponible:95000, fecha:'2026-11-02' });
});

test('mejoras: fallo de almacenamiento revierte ingreso y datos complementarios completos', async t => {
    const { page } = await abrir(t);
    assert.deepEqual(await page.evaluate(() => {
        const antes = JSON.stringify(construirPaquete());
        const set = Storage.prototype.setItem;
        Storage.prototype.setItem = () => { throw new Error('Sin espacio'); };
        let rechazado = false;
        try { editarIngreso('n1', { referencia:'No persistir', monto:'900', periodo:'unico', fecha:'2026-11-01' }, 'Prueba'); }
        catch { rechazado = true; }
        Storage.prototype.setItem = set;
        return { rechazado, intacto:antes === JSON.stringify(construirPaquete()) };
    }), { rechazado:true, intacto:true });
});

test('mejoras: formulario corrige ingreso y rechaza referencias duplicadas', async t => {
    const { page } = await abrir(t);
    await (await controlPrueba(page,'#editor-ingresos > summary')).click();
    await (await controlPrueba(page,'#editar-ingreso-id')).selectOption('n1');
    await (await controlPrueba(page,'#editar-ingreso-nombre')).fill('Mi ingreso corregido');
    await (await controlPrueba(page,'#editar-ingreso-importe')).fill('1300');
    await (await controlPrueba(page,'#editar-ingreso-fecha')).fill('2026-11-03');
    await (await controlPrueba(page,'#editar-ingreso-motivo')).fill('Captura inicial incorrecta');
    await (await controlPrueba(page,'#guardar-edicion-ingreso')).click();
    assert.match(await page.locator('#mensaje-editar-ingreso').textContent(), /Ingreso corregido/);
    assert.equal(await page.evaluate(() => nominas[0].montoCentavos), 130000);
    assert.equal(await page.evaluate(() => {
        const n = copiar(nominas[0]); n.id = 'n2'; n.referencia = 'Segundo';
        nominas.push(n); guardar();
        try { editarIngreso('n2', {referencia:'Mi ingreso corregido',monto:'1300',periodo:'semanal',fecha:'2026-11-03'}, 'Duplicar'); return false; }
        catch { return true; }
    }), true);
});

test('mejoras: vencimientos no pagan deudas y distinguen hoy, vencida y próxima', async t => {
    const { page } = await abrir(t);
    assert.deepEqual(await page.evaluate(() => {
        guardarVencimiento('d1','2026-11-25');
        const estados = ['2026-11-20','2026-11-23','2026-11-25'].map(f => estadoVencimiento(f,'2026-11-23').clase);
        return { estados, fecha:mejoras.vencimientos[0].fecha, liquidada:deudas[0].liquidada,
            libre:calcularResumenFinanciero().disponible };
    }), { estados:['urgente','urgente','proxima'], fecha:'2026-11-25', liquidada:false, libre:100000 });
    await page.reload();
    assert.equal(await page.evaluate(() => mejoras.vencimientos[0].fecha), '2026-11-25');
});

test('mejoras: metas clasifican ahorro, rechazan retiro excesivo y preservan el total', async t => {
    const { page } = await abrirGastosPrueba(t);
    assert.deepEqual(await page.evaluate(() => {
        guardarMetaAhorro('', 'Emergencia','1000');
        const id = mejoras.metas[0].id;
        const aporte = registrarAhorroVinculado('aportacion','Fondo','200','n1',id,'2026-11-01');
        const retiro = registrarAhorroVinculado('retiro','Uso','50','',id,'2026-11-02');
        const excesivo = registrarAhorroVinculado('retiro','No alcanza','151','',id,'2026-11-03');
        const sinGeneral = registrarAhorroVinculado('retiro','General vacío','1','','','2026-11-03');
        const saldo = saldosMetas().get(id), general = saldosMetas().get('');
        return { aporte,retiro,excesivo,sinGeneral,saldo,general,total:calcularSaldoAhorro(movimientosAhorros),
            disponible:calcularResumenFinanciero().disponible };
    }), { aporte:true,retiro:true,excesivo:false,sinGeneral:false,saldo:15000,general:0,total:15000,disponible:180000 });
    await page.reload();
    assert.equal(await page.evaluate(() => guardadoHabilitado), true);
});

test('mejoras: asignación de ahorro existente no crea dinero y protege retiros históricos', async t => {
    const { page } = await abrirGastosPrueba(t);
    assert.deepEqual(await page.evaluate(() => {
        registrarAhorroVinculado('aportacion','Previo','200','n1');
        guardarMetaAhorro('', 'Viaje','500');
        const id = mejoras.metas[0].id, m = movimientosAhorros[0].id;
        asignarMovimientoMeta(m,id);
        const meta = saldosMetas().get(id), total = calcularSaldoAhorro(movimientosAhorros);
        registrarAhorroVinculado('retiro','Reserva','50','',id);
        let bloqueado = false;
        try { asignarMovimientoMeta(m,''); } catch { bloqueado = true; }
        const anulacion = anularMovimientoAhorro(m,'No debe dejar negativo');
        return { meta,total,bloqueado,anulacion,saldo:saldosMetas().get(id) };
    }), { meta:20000,total:20000,bloqueado:true,anulacion:false,saldo:15000 });
});

test('mejoras: recurrencias mensuales mantienen el día ancla y años bisiestos', async t => {
    const { page } = await abrir(t);
    assert.deepEqual(await page.evaluate(() => {
        const mensual = {inicio:'2024-01-31',frecuencia:'mensual',ocurrencias:[]};
        const anual = {inicio:'2024-02-29',frecuencia:'anual',ocurrencias:[]};
        return [fechaOcurrencia(mensual,1),fechaOcurrencia(mensual,2),fechaOcurrencia(anual,1),fechaOcurrencia(anual,4)];
    }), ['2024-02-29','2024-03-31','2025-02-28','2028-02-29']);
});

test('mejoras: gasto recurrente no descuenta hasta confirmar y rechaza doble pago', async t => {
    const { page } = await abrirGastosPrueba(t);
    assert.deepEqual(await page.evaluate(() => {
        agregarCategoriaGasto('Servicios');
        crearGastoRecurrente({nombre:'Internet',monto:'100',subcategoriaId:categoriasGastos[0].id,inicio:'2026-01-01',frecuencia:'mensual'});
        const id = mejoras.recurrentes[0].id;
        const antes = calcularResumenFinanciero().disponible;
        confirmarRecurrente(id,0,'n1','2026-01-02');
        let doble = false; try { confirmarRecurrente(id,0,'n1','2026-01-02'); } catch { doble = true; }
        confirmarRecurrente(id,1,'','2026-02-01',true);
        return { antes,despues:calcularResumenFinanciero().disponible,doble,gastos:gastosBasicos.length,
            ocurrencias:mejoras.recurrentes[0].ocurrencias.length,proxima:fechaOcurrencia(mejoras.recurrentes[0]) };
    }), { antes:200000,despues:190000,doble:true,gastos:1,ocurrencias:2,proxima:'2026-03-01' });
    await page.reload();
    assert.equal(await page.evaluate(() => guardadoHabilitado), true);
});

test('mejoras: recurrencias bloquean saldo insuficiente, categoría archivada y fallo de guardado', async t => {
    const { page } = await abrirGastosPrueba(t);
    assert.deepEqual(await page.evaluate(() => {
        agregarCategoriaGasto('Renta');
        crearGastoRecurrente({nombre:'Renta',monto:'1200',subcategoriaId:categoriasGastos[0].id,inicio:'2026-01-01',frecuencia:'mensual'});
        const id = mejoras.recurrentes[0].id;
        let sinSaldo = false, archivada = false, fallo = false;
        try { confirmarRecurrente(id,0,'n1','2026-01-01'); } catch { sinSaldo = true; }
        archivarCategoriaGasto(categoriasGastos[0].id,true);
        try { confirmarRecurrente(id,0,'n1','2026-01-01'); } catch { archivada = true; }
        const original = Storage.prototype.setItem;
        Storage.prototype.setItem = () => { throw new Error('No guardar'); };
        try { confirmarRecurrente(id,0,'','2026-01-01',true); } catch { fallo = true; }
        Storage.prototype.setItem = original;
        return { sinSaldo,archivada,fallo,gastos:gastosBasicos.length,ocurrencias:mejoras.recurrentes[0].ocurrencias.length };
    }), {sinSaldo:true,archivada:true,fallo:true,gastos:0,ocurrencias:0});
});

test('mejoras: actividad filtra concepto, fecha, categoría, nómina y excluye anulados de resumen', async t => {
    const { page } = await abrirGastosPrueba(t);
    assert.deepEqual(await page.evaluate(() => {
        fijarFechaMovimiento(mejoras,'ingreso','n1','2026-11-01'); guardar();
        agregarCategoriaGasto('Comida');
        registrarGastoBasico({nominaId:'n1',subcategoriaId:categoriasGastos[0].id,concepto:'Café',fecha:'2026-11-02',monto:'100'});
        registrarGastoBasico({nominaId:'n1',subcategoriaId:categoriasGastos[0].id,concepto:'Otro mes',fecha:'2026-10-02',monto:'50'});
        const filas = filtrarActividad(movimientosUnificados(),{buscar:'cafe',desde:'2026-11-01',hasta:'2026-11-30',nominaId:'n1',categoriaId:'basicos'});
        const mes = resumenMes('2026-11');
        anularGastoBasico(gastosBasicos[0].id,'Duplicado');
        return { encontrados:filas.length,ingresos:mes.ingresos,gastos:mes.gastos,
            despues:resumenMes('2026-11').gastos,activos:filtrarActividad(movimientosUnificados(),{tipo:'gasto',estado:'activo'}).length };
    }), {encontrados:1,ingresos:200000,gastos:10000,despues:0,activos:1});
});

test('mejoras: fechas de apartados y pagos no cuentan transferencias como dinero nuevo', async t => {
    const { page } = await abrir(t,true);
    assert.deepEqual(await page.evaluate(() => {
        registrarApartadoGrupo('g1','100'); distribuirFondoGrupo('g1'); liquidarDeuda('d1');
        const filas = movimientosUnificados();
        const mes = resumenMes(fechaLocalGasto().slice(0,7));
        return {apartados:filas.filter(f=>f.tipo==='apartado').length,pagos:filas.filter(f=>f.tipo==='pago').length,
            apartado:mes.apartados,pago:mes.pagos,sinFecha:mes.sinFecha};
    }), {apartados:1,pagos:1,apartado:10000,pago:10000,sinFecha:1});
});

test('mejoras: copias inválidas se rechazan sin borrar metas ni saldos', async t => {
    const { page } = await abrirGastosPrueba(t);
    assert.deepEqual(await page.evaluate(() => {
        guardarMetaAhorro('','Fondo','100');
        const antes = JSON.stringify(construirPaquete());
        const mala = copiar(construirPaquete());
        mala.mejoras.destinosAhorro.push({movimientoId:'inexistente',metaId:mejoras.metas[0].id});
        return {rechazada:!aplicarDatos(mala),intacto:antes===JSON.stringify(construirPaquete())};
    }), {rechazada:true,intacto:true});
});

test('mejoras: borrado total elimina fechas, metas, programaciones y anulaciones', async t => {
    const { page } = await abrirGastosPrueba(t);
    await page.evaluate(() => {
        guardarMetaAhorro('','Borrar','100');
        agregarCategoriaGasto('Servicios');
        crearGastoRecurrente({nombre:'Borrar',monto:'10',subcategoriaId:categoriasGastos[0].id,inicio:'2026-01-01',frecuencia:'mensual'});
        guardarVencimiento('d1','2026-12-01');
        fijarFechaMovimiento(mejoras,'ingreso','n1','2026-11-01'); guardar();
    });
    await (await controlPrueba(page,'#gestionar-datos')).click();
    await Promise.all([page.waitForEvent('load'),borrarTodoEnPrueba(page)]);
    assert.equal(await page.evaluate(() => JSON.stringify(mejoras)===JSON.stringify(mejorasIniciales())), true);
});

test('mejoras: paneles abiertos son accesibles y no desbordan en móvil', async t => {
    const { page, errors } = await abrirGastosPrueba(t);
    await page.setViewportSize({width:320,height:850});
    await (await controlPrueba(page,'#editor-ingresos > summary')).click();
    await (await controlPrueba(page,'#editar-ingreso-id')).selectOption('n1');
    await (await controlPrueba(page,'#panel-actividad > summary')).click();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth>innerWidth),false);
    await clickRutaPrueba(page, "boton-ahorro");
    await (await controlPrueba(page,'#editor-meta > summary')).click();
    await (await controlPrueba(page,'#meta-nombre')).fill('Emergencia');
    await (await controlPrueba(page,'#meta-objetivo')).fill('1000');
    await (await controlPrueba(page,'#formulario-meta button[type=submit]')).click();
    assert.equal(await page.locator('#lista-metas article').count(),1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth>innerWidth),false);
    assert.deepEqual(errors,[]);
});

test('mejoras: interfaz de recurrentes confirma un pago y rechaza una plantilla duplicada', async t => {
    const { page } = await abrirGastosPrueba(t);
    await page.evaluate(() => agregarCategoriaGasto('Servicios'));
    await (await controlPrueba(page,'#abrir-gastos')).click();
    await (await controlPrueba(page,'#editor-recurrente > summary')).click();
    await (await controlPrueba(page,'#recurrente-nombre')).fill('Internet');
    await (await controlPrueba(page,'#recurrente-importe')).fill('100');
    const categoria = await page.evaluate(() => categoriasGastos[0].id);
    await (await controlPrueba(page,'#recurrente-categoria')).selectOption(categoria);
    await (await controlPrueba(page,'#recurrente-inicio')).fill('2026-01-01');
    await (await controlPrueba(page,'#formulario-recurrente button:not(.boton-select)')).click();
    assert.equal(await page.locator('#lista-recurrentes article').count(),1);
    assert.equal(await page.evaluate(() => gastosBasicos.length),0);
    await (await controlPrueba(page,'#lista-recurrentes select')).selectOption('n1');
    await (await controlPrueba(page,'#lista-recurrentes form button[type=submit]')).click();
    assert.match(await page.locator('#mensaje-recurrentes').textContent(), /una sola vez/);
    assert.equal(await page.evaluate(() => gastosBasicos.length),1);
    assert.equal(await page.evaluate(() => {
        try { crearGastoRecurrente({nombre:'Internet',monto:'100',subcategoriaId:categoriasGastos[0].id,
            inicio:'2026-01-01',frecuencia:'mensual'}); return false; } catch { return true; }
    }),true);
});

test('mejoras: resumen mensual y de ingreso se actualizan desde los controles', async t => {
    const { page } = await abrirGastosPrueba(t);
    await page.evaluate(() => { fijarFechaMovimiento(mejoras,'ingreso','n1','2026-11-01'); guardar(); });
    await (await controlPrueba(page,'.centro-actividad > details')).first().locator('summary').click();
    await (await controlPrueba(page,'#resumen-mes')).fill('2026-11');
    await page.locator('#resumen-mes').dispatchEvent('change');
    assert.match(await page.locator('#metricas-periodo').textContent(), /2,000/);
    await (await controlPrueba(page,'#resumen-modo')).selectOption('nomina');
    await (await controlPrueba(page,'#periodo-nomina-resumen')).selectOption('n1');
    assert.match(await page.locator('#nota-periodo').textContent(), /Uso del ingreso seleccionado/);
    assert.match(await page.locator('#metricas-periodo').textContent(), /Disponible/);
});

test('mejoras: registro recurrente adulterado y movimientos futuros no descuentan dinero', async t => {
    const { page } = await abrirGastosPrueba(t);
    assert.deepEqual(await page.evaluate(() => {
        agregarCategoriaGasto('Servicios');
        crearGastoRecurrente({nombre:'Internet',monto:'100',subcategoriaId:categoriasGastos[0].id,inicio:'2026-01-01',frecuencia:'mensual'});
        confirmarRecurrente(mejoras.recurrentes[0].id,0,'n1','2026-01-01');
        const datos = copiar(construirPaquete());
        datos.mejoras.recurrentes[0].ocurrencias[0].gastoId = 'inexistente';
        const invalido = !aplicarDatos(datos);
        crearGastoRecurrente({nombre:'Futuro',monto:'100',subcategoriaId:categoriasGastos[0].id,inicio:'2099-01-01',frecuencia:'mensual'});
        let futuro = false;
        try { confirmarRecurrente(mejoras.recurrentes[1].id,0,'n1',fechaLocalGasto()); } catch { futuro = true; }
        return {invalido,futuro,gastos:gastosBasicos.length};
    }), {invalido:true,futuro:true,gastos:1});
});

test('local: validación y copia no modifican los datos; no quedan cuentas ni nube', async t => {
    const { page, errors } = await abrir(t);
    assert.equal(await page.locator('#panel-nube').count(), 0);
    assert.equal(await page.locator('script[src*="sincronizacion"]').count(), 0);
    assert.deepEqual(await page.evaluate(() => {
        const antes = JSON.stringify(construirPaquete());
        const copia = crearCopiaLocal();
        return {version:copia.version,fecha:Number.isFinite(Date.parse(copia.creadaEn)),
            valida:aplicarDatos(copia.datos,true),intacta:antes===JSON.stringify(construirPaquete())};
    }), {version:9,fecha:true,valida:true,intacta:true});
    assert.deepEqual(errors,[]);
});

test('offline: preparar, cerrar y reabrir sin red conserva ingresos nuevos', async t => {
    const { page, errors } = await abrir(t);
    await page.waitForFunction(() => document.querySelector('#estado-offline').dataset.listo === 'true');
    await page.context().setOffline(true);
    await page.reload();
    assert.match(await page.locator('#estado-conexion').textContent(), /Sin conexión/);
    await (await controlPrueba(page,'#referencia-nomina')).fill('Ingreso sin internet');
    await (await controlPrueba(page,'#neto-nomina')).fill('750');
    await (await controlPrueba(page,'#periodo-nomina')).selectOption('semanal');
    await (await controlPrueba(page,'#confirmar-nomina')).click();
    const nueva = await page.context().newPage();
    await page.close();
    await nueva.goto(url);
    assert.equal(await nueva.evaluate(() => nominas.some(n=>n.referencia==='Ingreso sin internet')),true);
    assert.equal(await nueva.evaluate(() => guardadoHabilitado),true);
    assert.deepEqual(errors,[]);
});

test('offline: funciona dentro de una subcarpeta como GitHub Pages', async t => {
    const context = await browser.newContext(); t.after(() => context.close());
    const page = await context.newPage(); await page.goto(url + '/app-prueba/');
    await page.waitForFunction(() => document.querySelector('#estado-offline').dataset.listo === 'true');
    const alcance = await page.evaluate(async()=> (await navigator.serviceWorker.getRegistration()).scope);
    assert.ok(alcance.endsWith('/app-prueba/'));
    await context.setOffline(true); await page.reload();
    assert.equal(await page.locator('#referencia-nomina').isVisible(),true);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
});

test('offline: caché contiene solo archivos, borrar datos no impide reabrir', async t => {
    const { page } = await abrir(t);
    await page.waitForFunction(() => document.querySelector('#estado-offline').dataset.listo === 'true');
    const urls = await page.evaluate(async()=>{
        const nombre=(await caches.keys()).find(k=>k.startsWith('mis-finanzas-app:'));
        return (await (await caches.open(nombre)).keys()).map(r=>new URL(r.url).pathname);
    });
    assert.ok(urls.some(p=>p.endsWith('/index.html')));
    assert.ok(urls.every(p=>!p.endsWith('.json')&&!p.includes('/api/')));
    await page.context().setOffline(true);
    await (await controlPrueba(page,'#gestionar-datos')).click();
    await Promise.all([page.waitForEvent('load'),borrarTodoEnPrueba(page)]);
    assert.equal(await page.evaluate(()=>nominas.length+deudas.length),0);
    await page.reload();
    assert.equal(await page.evaluate(()=>guardadoHabilitado),true);
});

test('offline: actualización espera confirmación, conserva datos y cachés ajenas', async t => {
    const { page } = await abrir(t);
    await page.waitForFunction(() => document.querySelector('#estado-offline').dataset.listo === 'true');
    await page.evaluate(async()=>{const c=await caches.open('cache-ajena');await c.put('/prueba-ajena',new Response('Conservar'));});
    versionWorkerPrueba = 1;
    try {
        await page.evaluate(async()=>{await (await navigator.serviceWorker.getRegistration()).update();});
        await page.waitForFunction(async()=>!!(await navigator.serviceWorker.getRegistration()).waiting);
        assert.equal(await page.evaluate(()=>nominas.length),1);
        await page.waitForFunction(()=>!document.getElementById('actualizar-app').hidden);
        await navegarPrueba(page,'datos');
        await Promise.all([page.waitForEvent('load'),page.locator('#actualizar-app').click()]);
        assert.equal(await page.evaluate(()=>nominas.length),1);
        assert.equal(await page.evaluate(async()=> (await caches.keys()).includes('cache-ajena')),true);
        await page.context().setOffline(true);await page.reload();
        assert.equal(await page.evaluate(()=>nominas.length),1);
    } finally {versionWorkerPrueba=0;}
});

test('copias locales: descarga versión 8 y restaura metas sin conexión', async t => {
    const { page } = await abrir(t);
    await page.evaluate(()=>guardarMetaAhorro('','Fondo personal','500'));
    await page.waitForFunction(()=>document.querySelector('#estado-offline').dataset.listo==='true');
    await page.context().setOffline(true);
    const copia=await page.evaluate(()=>crearCopiaLocal());
    await navegarPrueba(page,'datos');
    const descarga=page.waitForEvent('download');
    await (await controlPrueba(page,'#exportar-copia')).click();
    assert.match((await descarga).suggestedFilename(), /^mis-finanzas-.*\.json$/);
    copia.datos.nominas[0].referencia='Restaurada desde archivo';
    await (await controlPrueba(page,'#archivo-copia')).setInputFiles({name:'copia.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(copia))});
    await page.waitForFunction(()=>document.querySelector('#mensaje-copia').textContent.includes('restaurada y guardada'));
    await page.reload();
    assert.equal(await page.evaluate(()=>nominas[0].referencia),'Restaurada desde archivo');
    assert.equal(await page.evaluate(()=>mejoras.metas[0].nombre),'Fondo personal');
});

test('copias locales: archivo corrupto y fallo de guardado conservan datos y memoria', async t => {
    const { page } = await abrir(t);
    const original=await page.evaluate(()=>localStorage.getItem(CLAVE_GUARDADO));
    await (await controlPrueba(page,'#archivo-copia')).setInputFiles({name:'mala.json',mimeType:'application/json',buffer:Buffer.from('{"app":"otra"}')});
    await page.waitForFunction(()=>document.querySelector('#mensaje-copia').className.includes('error'));
    assert.equal(await page.evaluate(()=>localStorage.getItem(CLAVE_GUARDADO)),original);
    assert.deepEqual(await page.evaluate(()=>{
        const copia=crearCopiaLocal();copia.datos.nominas[0].referencia='No guardar';
        const antes=JSON.stringify(construirPaquete()),set=Storage.prototype.setItem;
        Storage.prototype.setItem=()=>{throw new Error('Sin espacio');};
        let fallo=false;try{restaurarCopiaLocal(copia);}catch{fallo=true;}
        Storage.prototype.setItem=set;
        return {fallo,intacto:antes===JSON.stringify(construirPaquete())};
    }),{fallo:true,intacto:true});
});

test('copias locales: recuperar almacenamiento corrupto y rechazar una pestaña desactualizada', async t => {
    const { page } = await abrir(t);
    const copia=await page.evaluate(()=>crearCopiaLocal());
    await page.evaluate(()=>localStorage.setItem(CLAVE_GUARDADO,'{invalido'));
    await page.reload();
    assert.equal(await page.evaluate(()=>guardadoHabilitado),false);
    await page.evaluate(c=>restaurarCopiaLocal(c),copia);
    assert.equal(await page.evaluate(()=>guardadoHabilitado),true);
    assert.equal(await page.evaluate(()=>nominas.length),1);
    assert.equal(await page.evaluate(c=>{
        localStorage.setItem(CLAVE_GUARDADO,localStorage.getItem(CLAVE_GUARDADO)+' ');
        try{restaurarCopiaLocal(c);return false;}catch{return true;}
    },copia),true);
});

test('instalación: manifiesto e iconos válidos y controles móviles sin desbordamiento', async t => {
    const { page } = await abrir(t);
    const manifest=await page.evaluate(async()=>await(await fetch('./manifest.webmanifest')).json());
    assert.equal(manifest.display,'standalone');assert.equal(manifest.scope,'./');
    assert.deepEqual(manifest.icons.map(i=>i.sizes),['192x192','512x512']);
    const dimensiones=await page.evaluate(async()=>{
        const result=[];
        for(const src of ['./icons/icon-192.png','./icons/icon-512.png']){
            const img=new Image();img.src=src;await img.decode();result.push(img.naturalWidth);
        }return result;
    });
    assert.deepEqual(dimensiones,[192,512]);
    await page.setViewportSize({width:320,height:850});
    await (await controlPrueba(page,'#panel-dispositivo summary')).click();
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
});

test('historial compacto: reduce espacio sin perder estados, motivos ni deshacer', async t => {
    const { page } = await abrir(t);
    const resultado = await page.evaluate(() => {
        for (let i = 0; i < 30; i++) {
            deudas[0].nombre = 'Nombre ' + i;
            if (!guardar()) throw new Error('Fallo al preparar historial');
        }
        const original = construirPaquete();
        const texto = localStorage.getItem(CLAVE_GUARDADO);
        const almacenado = JSON.parse(texto);
        const completo = JSON.stringify(original);
        const copia = crearCopiaLocal();
        window.historialEsperado = JSON.stringify(historialCorrecciones);
        return { reducido: texto.length < completo.length * 0.7,
            entradas: almacenado.historialCorrecciones.length,
            marcador: almacenado.historialCompacto,
            sinAntes: !Object.hasOwn(almacenado.historialCorrecciones[1], 'antes'),
            mismos: JSON.stringify(aplicarDatos(almacenado, "normalizar").historialCorrecciones) === JSON.stringify(original.historialCorrecciones),
            exportacionCompleta: !Object.hasOwn(copia.datos, 'historialCompacto') &&
                copia.datos.historialCorrecciones.every(e => e.antes && e.despues),
            historial: window.historialEsperado };
    });
    assert.equal(resultado.reducido, true);
    assert.equal(resultado.marcador, 1);
    assert.equal(resultado.sinAntes, true);
    assert.equal(resultado.mismos, true);
    assert.equal(resultado.exportacionCompleta, true);
    await page.reload();
    assert.equal(await page.evaluate(()=>JSON.stringify(historialCorrecciones)), resultado.historial);
    assert.equal(await page.evaluate(()=>deshacerUltimoCambio('Volver al nombre anterior',ultimaCorreccionDisponible().id)),true);
    await page.reload();
    assert.equal(await page.evaluate(()=>deudas[0].nombre),'Nombre 28');
});

test('historial compacto: importa copia completa antigua y conserva independencia entre estados', async t => {
    const { page } = await abrir(t);
    const copia = await page.evaluate(() => {
        deudas[0].nombre = 'Segundo nombre'; guardar();
        deudas[0].nombre = 'Tercer nombre'; guardar();
        return crearCopiaLocal();
    });
    await page.evaluate(c => restaurarCopiaLocal(c), copia);
    await page.reload();
    assert.deepEqual(await page.evaluate(()=>crearCopiaLocal().datos.historialCorrecciones), copia.datos.historialCorrecciones);
    assert.equal(await page.evaluate(() => {
        const anterior = historialCorrecciones[0].despues.deudas[0].nombre;
        historialCorrecciones[1].antes.deudas[0].nombre = 'Cambio solo en memoria';
        return historialCorrecciones[0].despues.deudas[0].nombre === anterior;
    }), true);
});

test('historial compacto: rechaza cadenas rotas o versiones desconocidas sin modificar datos', async t => {
    const { page } = await abrir(t);
    const resultado = await page.evaluate(() => {
        deudas[0].nombre = 'Otro nombre'; guardar();
        deudas[0].nombre = 'Nombre final'; guardar();
        const original = JSON.stringify(construirPaquete());
        const compacto = JSON.parse(localStorage.getItem(CLAVE_GUARDADO));
        const casos = [
            { ...compacto, historialCompacto: 2 },
            { ...compacto, historialCorrecciones: [null] },
            { ...compacto, historialCorrecciones: [{...compacto.historialCorrecciones[0],antes:undefined}] },
            { ...compacto, historialCorrecciones: compacto.historialCorrecciones.map((e,i)=>
                i === 1 ? {...e,despues:{deudas:[],gruposDeudas:[]}} : e) }
        ];
        const rechazados = casos.every(c => !aplicarDatos(c, true));
        return { rechazados, intacto: original === JSON.stringify(construirPaquete()) };
    });
    assert.deepEqual(resultado,{rechazados:true,intacto:true});
});

test('historial compacto: error de escritura conserva historial y datos anteriores', async t => {
    const { page } = await abrir(t);
    assert.deepEqual(await page.evaluate(() => {
        deudas[0].nombre = 'Antes del fallo'; guardar();
        const original = localStorage.getItem(CLAVE_GUARDADO);
        const historial = JSON.stringify(historialCorrecciones);
        const set = Storage.prototype.setItem;
        Storage.prototype.setItem = () => {throw new DOMException('Sin espacio','QuotaExceededError');};
        deudas[0].nombre = 'Cambio rechazado';
        let resultado;
        try {resultado=guardar();} finally {Storage.prototype.setItem=set;}
        return {resultado,igual:localStorage.getItem(CLAVE_GUARDADO)===original,
            historial:JSON.stringify(historialCorrecciones)===historial,nombre:deudas[0].nombre};
    }),{resultado:false,igual:true,historial:true,nombre:'Antes del fallo'});
    await page.reload();
    assert.equal(await page.evaluate(()=>deudas[0].nombre),'Antes del fallo');
});

test('offline: cancelar la actualización conserva versión, datos y formulario', async t => {
    const { page } = await abrir(t);
    await page.waitForFunction(()=>document.querySelector('#estado-offline').dataset.listo==='true');
    versionWorkerPrueba = 2;
    try {
        await page.evaluate(async()=>await(await navigator.serviceWorker.getRegistration()).update());
        await page.waitForFunction(()=>!document.getElementById('actualizar-app').hidden);
        await (await controlPrueba(page,'#referencia-nomina')).fill('Borrador pendiente');
        page.removeAllListeners('dialog');
        page.on('dialog',d=>d.dismiss());
        await (await controlPrueba(page,'#actualizar-app')).click();
        assert.equal(await page.evaluate(()=>actualizacionSolicitada),false);
        assert.equal(await page.locator('#referencia-nomina').inputValue(),'Borrador pendiente');
        assert.equal(await page.evaluate(()=>nominas.length),1);
        assert.equal(await page.evaluate(async()=>!!(await navigator.serviceWorker.getRegistration()).waiting),true);
    } finally {versionWorkerPrueba=0;}
});

async function borrarTodoEnPrueba(page) {
    await (await controlPrueba(page,'#formulario-borrado-total button:not(.boton-select)')).click();
    await page.getByRole('button',{name:'Sí',exact:true}).click();
}
async function prepararGestionPrueba(t) {
    const {page}=await abrir(t);
    await page.evaluate(()=>{
        const d=crearDatosIniciales();
        d.nominas=[{version:1,id:'n1',referencia:'Ingreso de prueba',periodo:'catorcenal',montoCentavos:200000,
            reparto:[{id:'basicos',nombre:'Básicos',porcentaje:100,montoCentavos:200000}]}];
        aplicarDatos(d);guardar();mostrarHistorialNominas();
    });return page;
}
test('gestión: gas y efectivo trasladan excedentes una sola vez',async t=>{
    const page=await prepararGestionPrueba(t);
    const r=await page.evaluate(()=>{
        for(const medio of ['tarjeta','efectivo']) {
            crearApartado('Gas '+medio,medio,'150',12);const id=gestion.apartados.at(-1).id;
            aportarBasico(id,'n1','150','2026-11');aportarBasico(id,'n1','150','2026-11');
            gastarApartado(id,'Gas','200','2026-11-15');cerrarMesApartado(id,'2026-11');
        }
        let doble=false;try{cerrarMesApartado(gestion.apartados[0].id,'2026-11');}catch{doble=true;}
        return {saldos:saldosApartados(),doble,disponible:calcularResumenFinanciero().disponible};
    });
    assert.deepEqual(r,{saldos:{emergencia:10000,efectivo:10000,reservado:0},doble:true,disponible:140000});
    await page.reload();assert.equal(await page.evaluate(()=>saldosApartados().emergencia),10000);
});
test('gestión: cuotas exactas, abonos parciales, atrasos y liquidación',async t=>{
    const page=await prepararGestionPrueba(t);
    assert.deepEqual(await page.evaluate(()=>{
        crearTarjeta('Tarjeta');const t=gestion.tarjetas[0].id;crearCompra(t,'Compra','1000',3,'2026-11');const id=gestion.tarjetas[0].compras[0].id;
        pagarCompra(t,id,'100','n1','basicos','2026-11-10');
        const parcial=resumenCompra(gestion.tarjetas[0].compras[0],'2026-11');
        const atraso=resumenCompra(gestion.tarjetas[0].compras[0],'2026-12').pendienteMes;
        pagarCompra(t,id,'900','n1','basicos','2026-12-01');
        const final=resumenCompra(gestion.tarjetas[0].compras[0],'2026-12');
        return {cuotas:[0,1,2].map(i=>cuotaCompra(gestion.tarjetas[0].compras[0],i)),parcial:parcial.pendienteMes,atraso,saldo:final.saldo,faltan:final.faltan,disponible:calcularResumenFinanciero().disponible};
    }),{cuotas:[33333,33333,33334],parcial:23333,atraso:56666,saldo:0,faltan:0,disponible:100000});
});
test('gestión: bloquea sobrepagos, sobregastos y doble uso de ingresos',async t=>{
    const page=await prepararGestionPrueba(t);
    assert.equal(await page.evaluate(()=>{
        crearTarjeta('Tarjeta');const t=gestion.tarjetas[0].id;crearCompra(t,'Compra','100',1,'2026-11');const c=gestion.tarjetas[0].compras[0].id;
        crearApartado('Renta','efectivo','1950',0);const a=gestion.apartados[0].id;aportarBasico(a,'n1','1950','2026-11');
        const antes=localStorage.getItem(CLAVE_GUARDADO);let rechazadas=0;
        for(const fn of [()=>pagarCompra(t,c,'101','n1','basicos','2026-11-01'),()=>pagarCompra(t,c,'60','n1','basicos','2026-11-01'),()=>gastarApartado(a,'Renta','2000','2026-11-02')])try{fn();}catch{rechazadas++;}
        return rechazadas===3&&localStorage.getItem(CLAVE_GUARDADO)===antes;
    }),true);
});
test('gestión: proyección instantánea no cambia el saldo real',async t=>{
    const page=await prepararGestionPrueba(t);
    assert.deepEqual(await page.evaluate(()=>{
        crearApartado('Fondo','tarjeta','100',12);const a=gestion.apartados[0].id;aportarBasico(a,'n1','100','2026-11');
        const antes=calcularResumenFinanciero().disponible;cambiarTasaApartado(a,24);
        return {doce:proyectarApartado(10000,12),veinticuatro:proyectarApartado(10000,24),cero:proyectarApartado(10000,0),igual:antes===calcularResumenFinanciero().disponible};
    }),{doce:11200,veinticuatro:12400,cero:10000,igual:true});
});
test('gestión: copia versión 9, recuperación y borrado total',async t=>{
    const page=await prepararGestionPrueba(t);
    const copia=await page.evaluate(()=>{
        crearTarjeta('Principal');crearApartado('Gas','tarjeta','150',12);aportarBasico(gestion.apartados[0].id,'n1','150','2026-11');
        return crearCopiaLocal();
    });
    assert.equal(copia.version,9);
    await page.evaluate(c=>restaurarCopiaLocal(c),copia);await page.reload();
    assert.deepEqual(await page.evaluate(()=>gestion),copia.datos.gestion);
    await (await controlPrueba(page,'#gestionar-datos')).click();
    await Promise.all([page.waitForEvent('load'),borrarTodoEnPrueba(page)]);
    assert.deepEqual(await page.evaluate(()=>gestion),{version:1,tarjetas:[],apartados:[],cartera:{version:1,cuentas:[],movimientos:[]}});
});
test('gestión: borrado Sí/No conserva o libera el saldo sin escribir',async t=>{
    const page=await prepararGestionPrueba(t);
    await page.evaluate(()=>{crearApartado('Gas','tarjeta','150',0);aportarBasico(gestion.apartados[0].id,'n1','150','2026-11');});
    await (await controlPrueba(page,'#apartados-basicos')).getByRole('button',{name:'Eliminar apartado',exact:true}).click();
    await page.getByRole('button',{name:'No',exact:true}).click();
    assert.equal(await page.evaluate(()=>gestion.apartados.length),1);
    await (await controlPrueba(page,'#apartados-basicos')).getByRole('button',{name:'Eliminar apartado',exact:true}).click();
    await page.getByRole('button',{name:'Sí',exact:true}).click();
    await page.waitForFunction(()=>gestion.apartados.length===0);
    assert.equal(await page.evaluate(()=>calcularResumenFinanciero().disponible),200000);
});
test('gestión: fallo de escritura y copia manipulada no pierden datos',async t=>{
    const page=await prepararGestionPrueba(t);
    assert.equal(await page.evaluate(()=>{
        const antes=localStorage.getItem(CLAVE_GUARDADO);const set=Storage.prototype.setItem;Storage.prototype.setItem=()=>{throw Error('Sin espacio');};
        let fallo=false;try{crearTarjeta('Fallida');}catch{fallo=true;}finally{Storage.prototype.setItem=set;}
        const copia=crearCopiaLocal();copia.datos.gestion.apartados=[{id:'dañado'}];
        return fallo&&gestion.tarjetas.length===0&&antes===localStorage.getItem(CLAVE_GUARDADO)&&!aplicarDatos(copia.datos,true);
    }),true);
});
test('gestión: formulario completo de tarjeta y compra',async t=>{
    const page=await prepararGestionPrueba(t);await clickRutaPrueba(page, "boton-deudas");
    await (await controlPrueba(page,'#tarjetas-credito')).getByText('＋ Agregar tarjeta',{exact:true}).click();
    await (await controlPrueba(page,'#nueva-tarjeta [name=nombre]')).fill('Mi tarjeta');
    await (await controlPrueba(page,'#nueva-tarjeta button:not(.boton-select)')).click();
    await (await controlPrueba(page,'#tarjetas-credito')).getByText('＋ Compra o saldo',{exact:true}).click();
    const f=page.locator('#tarjetas-credito form[id^=compra-]');
    await f.locator('[name=nombre]').fill('Computadora');await f.locator('[name=total]').fill('1200');await f.locator('[name=meses]').fill('12');
    await f.locator('button:not(.boton-select)').click();
    assert.equal(await page.evaluate(()=>gestion.tarjetas[0].compras[0].totalCentavos),120000);
    await page.setViewportSize({width:320,height:850});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
});

test('offline: primera instalación no anuncia actualización ficticia',async t=>{
    const {page}=await abrir(t);
    await page.waitForFunction(()=>document.querySelector('#estado-offline').dataset.listo==='true');
    assert.equal(await page.evaluate(()=>document.getElementById('actualizar-app').hidden),true);
});
test('gestión: migración conserva importes y permite reasignarlos',async t=>{
    const page=await prepararGestionPrueba(t);
    assert.deepEqual(await page.evaluate(()=>{
        const d=crearDatosIniciales();
        const antiguo="inver"+"siones";
        d.categorias=[{id:'basicos',nombre:'Básicos',porcentaje:80},{id:antiguo,nombre:'Categoría anterior',porcentaje:20}];
        d.nominas=[{version:1,id:'n1',referencia:'Anterior',periodo:'mensual',montoCentavos:100000,reparto:[
            {id:'basicos',nombre:'Básicos',porcentaje:80,montoCentavos:80000},{id:antiguo,nombre:'Categoría anterior',porcentaje:20,montoCentavos:20000}]}];
        const ok=aplicarDatos(d)&&guardar();
        const pendiente=nominas[0].reparto.find(c=>c.id==='pendiente').montoCentavos;
        const plantilla=categorias.reduce((s,c)=>s+c.porcentaje,0);
        reasignarPendiente('n1','basicos');
        return {ok,pendiente,plantilla,reparto:nominas[0].reparto.map(c=>c.montoCentavos),total:calcularResumenFinanciero().disponible};
    }),{ok:true,pendiente:20000,plantilla:80,reparto:[100000],total:100000});
});

async function clickRutaPrueba(page,id) {
    if(await (await controlPrueba(page,'#abrir-navegacion')).isVisible() && await (await controlPrueba(page,'#abrir-navegacion')).getAttribute('aria-expanded')!=='true') await (await controlPrueba(page,'#abrir-navegacion')).click();
    await page.locator('#'+id).click();
}
test('lateral: árbol a la izquierda, ramas independientes y subrutas',async t=>{
    const {page}=await abrir(t);
    assert.equal(await page.locator('#panel-navegacion').evaluate(e=>getComputedStyle(e).position),'fixed');
    await (await controlPrueba(page,'[data-grupo=ingresos] > summary')).click();
    assert.equal(await page.locator('[data-grupo=ahorro]').getAttribute('open'),'');
    await (await controlPrueba(page,'[data-grupo=ingresos] > summary')).click();
    await (await controlPrueba(page,'[data-ruta=gastos]')).click();
    assert.equal(await page.locator('#vista-gastos').isVisible(),true);
    await (await controlPrueba(page,'[data-ruta=tarjetas]')).click();
    assert.equal(await page.locator('#tarjetas-credito').isVisible(),true);
    assert.match(page.url(),/#tarjetas$/);
    await page.reload();
    assert.equal(await page.locator('[data-ruta=tarjetas]').getAttribute('aria-current'),'page');
    await page.goBack();
    assert.equal(await page.locator('#vista-gastos').isVisible(),true);
});
test('lateral: móvil cierra con Escape y devuelve el foco',async t=>{
    const {page}=await abrir(t);await page.setViewportSize({width:390,height:844});
    await (await controlPrueba(page,'#abrir-navegacion')).click();
    assert.equal(await page.locator('main').evaluate(e=>e.inert),true);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('main').evaluate(e=>e.inert),false);
    assert.equal(await page.evaluate(()=>document.activeElement.id),'abrir-navegacion');
    await (await controlPrueba(page,'#abrir-navegacion')).click();
    await (await controlPrueba(page,'[data-ruta=destinos]')).click();
    assert.equal(await page.locator('#abrir-navegacion').getAttribute('aria-expanded'),'false');
    assert.equal(await page.locator('main').evaluate(e=>e.inert),false);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
});
test('lateral: fondos por apartado sin duplicar el ahorro y opción de añadir',async t=>{
    const page=await prepararGestionPrueba(t);
    await page.evaluate(()=>{
        crearApartado('Gas','tarjeta','150',0);const a=gestion.apartados[0].id;
        aportarBasico(a,'n1','150','2026-11');gastarApartado(a,'Gas','100','2026-11-15');cerrarMesApartado(a,'2026-11');
        crearApartado('Internet','tarjeta','200',0);
    });
    const enlace=page.locator('#enlaces-fondos button:not(.boton-select)').filter({hasText:'Gas'});await enlace.click();
    assert.match(await page.locator('#ahorros-apartados').textContent(),/Fondo de emergencia Gas/);
    assert.equal(await page.evaluate(()=>calcularResumenFinanciero().ahorroActual),5000);
    await (await controlPrueba(page,'#panel-navegacion [data-ruta=nuevo-fondo]')).click();
    assert.equal(await page.locator('#nuevo-apartado').isVisible(),true);
    assert.equal(await page.locator('#nuevo-apartado [name=medio]').inputValue(),'tarjeta');
    await (await controlPrueba(page,'#nuevo-apartado [name=nombre]')).fill('Agua');
    await (await controlPrueba(page,'#nuevo-apartado [name=monto]')).fill('50');
    await (await controlPrueba(page,'#nuevo-apartado button:not(.boton-select)')).click();
    assert.equal(await page.locator('#enlaces-fondos button:not(.boton-select)').count(),3);
});
test('crédito: límite editable, disponible y sobrelímite no alteran saldos',async t=>{
    const page=await prepararGestionPrueba(t);
    assert.deepEqual(await page.evaluate(()=>{
        crearTarjeta('Banco','1000','25','10');const id=gestion.tarjetas[0].id;
        crearCompra(id,'Compra','600',3,'2026-11');
        const usado=resumenCredito(gestion.tarjetas[0]);
        let bloqueado=false;try{crearCompra(id,'Exceso','401',1,'2026-11');}catch{bloqueado=true;}
        editarTarjeta(id,'Banco nuevo','500','28','15');
        const reducido=resumenCredito(gestion.tarjetas[0]);
        const c=gestion.tarjetas[0].compras[0].id;pagarCompra(id,c,'200','n1','basicos','2026-11-24');
        return {usado,bloqueado,reducido,final:resumenCredito(gestion.tarjetas[0]),ingreso:calcularResumenFinanciero().disponible};
    }),{usado:{utilizado:60000,limite:100000,disponible:40000,excedido:0},bloqueado:true,
        reducido:{utilizado:60000,limite:50000,disponible:0,excedido:10000},
        final:{utilizado:40000,limite:50000,disponible:10000,excedido:0},ingreso:180000});
    await page.reload();assert.equal(await page.evaluate(()=>gestion.tarjetas[0].nombre),'Banco nuevo');
});
test('crédito: meses cortos, año bisiesto y pago del siguiente mes',async t=>{
    const page=await prepararGestionPrueba(t);
    assert.deepEqual(await page.evaluate(()=>[
        fechasTarjeta({diaCorte:31,diaPago:10},'2026-02'),
        fechasTarjeta({diaCorte:31,diaPago:31},'2028-02'),
        fechasTarjeta({diaCorte:5,diaPago:31},'2026-02'),
        fechasTarjeta({diaCorte:25,diaPago:10},'2026-12')
    ]),[{corte:'2026-02-28',pago:'2026-03-10'},{corte:'2028-02-29',pago:'2028-03-31'},
        {corte:'2026-02-05',pago:'2026-02-28'},{corte:'2026-12-25',pago:'2027-01-10'}]);
});
test('crédito: copia antigua sin límite y copia nueva mantienen movimientos',async t=>{
    const page=await prepararGestionPrueba(t);
    const copia=await page.evaluate(()=>{
        crearTarjeta('Antes');const c=crearCopiaLocal();delete c.datos.gestion.tarjetas[0].limiteCentavos;delete c.datos.gestion.tarjetas[0].diaCorte;delete c.datos.gestion.tarjetas[0].diaPago;
        restaurarCopiaLocal(c);return crearCopiaLocal();
    });
    assert.equal(copia.datos.gestion.tarjetas[0].limiteCentavos,null);
    await page.evaluate(()=>editarTarjeta(gestion.tarjetas[0].id,'Editada','2500','20','5'));
    const nueva=await page.evaluate(()=>crearCopiaLocal());
    await page.evaluate(c=>restaurarCopiaLocal(c),nueva);await page.reload();
    assert.deepEqual(await page.evaluate(()=>gestion.tarjetas),nueva.datos.gestion.tarjetas);
});
test('crédito: valores inválidos y error al guardar conservan datos',async t=>{
    const page=await prepararGestionPrueba(t);
    assert.equal(await page.evaluate(()=>{
        crearTarjeta('Banco','1000','20','5');const id=gestion.tarjetas[0].id,antes=localStorage.getItem(CLAVE_GUARDADO);
        let rechazados=0;for(const fn of [()=>editarTarjeta(id,'Banco','-1','20','5'),()=>editarTarjeta(id,'Banco','1000','32','5'),()=>editarTarjeta(id,'Banco','1000','2.5','5')])try{fn();}catch{rechazados++;}
        const set=Storage.prototype.setItem;Storage.prototype.setItem=()=>{throw Error('Sin espacio');};
        try{editarTarjeta(id,'Cambio','500','21','6');}catch{rechazados++;}finally{Storage.prototype.setItem=set;}
        return rechazados===4&&localStorage.getItem(CLAVE_GUARDADO)===antes&&gestion.tarjetas[0].nombre==='Banco';
    }),true);
});
test('crédito: formulario permite editar límite y días',async t=>{
    const page=await prepararGestionPrueba(t);await clickRutaPrueba(page,'boton-deudas');
    await (await controlPrueba(page,'#tarjetas-credito')).getByText('＋ Agregar tarjeta',{exact:true}).click();
    const f=page.locator('#nueva-tarjeta');
    await f.locator('[name=nombre]').fill('Banco');await f.locator('[name=limite]').fill('5000');await f.locator('[name=corte]').fill('25');await f.locator('[name=pago]').fill('10');await f.locator('button:not(.boton-select)').click();
    await page.getByText('Editar límite y fechas',{exact:true}).click();
    const editar=page.locator('form[id^=editar-tarjeta-]');await editar.locator('[name=limite]').fill('6000');await editar.locator('[name=pago]').fill('15');await editar.locator('button:not(.boton-select)').click();
    assert.equal(await page.evaluate(()=>gestion.tarjetas[0].limiteCentavos),600000);
    assert.equal(await page.evaluate(()=>gestion.tarjetas[0].diaPago),15);
});

test('lateral: cerrar el menú conserva el bloqueo por reinicio externo',async t=>{
    const {page}=await abrir(t);await page.setViewportSize({width:390,height:844});
    await (await controlPrueba(page,'#abrir-navegacion')).click();
    await page.evaluate(()=>bloquearPantallaPorReinicio('Datos cambiados en otra pestaña.'));
    await page.evaluate(()=>cambiarMenuLateral(false,false));
    assert.equal(await page.locator('main').evaluate(e=>e.inert),true);
    assert.equal(await page.evaluate(()=>guardar()),false);
});

async function controlPrueba(page,selector){
 const control=page.locator(selector);
 const ruta=await control.first().evaluate(e=>{
 const p=e.closest("[data-pagina]");return p&&p.hidden?p.dataset.pagina:null;
 });
 if(ruta)await navegarPrueba(page,ruta);
 return control;
}
async function navegarPrueba(page,ruta){
 const abrir=page.locator("#abrir-navegacion");
 if(await abrir.isVisible()&&await abrir.getAttribute("aria-expanded")!=="true")await abrir.click();
 const boton=page.locator('#panel-navegacion [data-ruta="'+ruta+'"]');
 const ramas=await boton.evaluate(e=>{const ids=[];for(let p=e.parentElement;p;p=p.parentElement)if(p.tagName==="DETAILS"&&!p.open)ids.unshift(p.dataset.grupo||p.id);return ids;});
 for(const r of ramas){const d=page.locator('[data-grupo="'+r+'"],#'+r);await d.locator(":scope > summary").click();await page.waitForFunction(r=>document.querySelector('[data-grupo="'+r+'"],#'+r).open,r);}
 await boton.click();
}

test('dashboard: una vista por opción, lateral izquierdo y navegación atrás',async t=>{
 const {page,errors}=await abrir(t);
 assert.equal(await page.locator('#panel-navegacion').evaluate(e=>e.getBoundingClientRect().left),0);
 for(const ruta of ['ingresos','gastos','destinos','actividad','simulador','ahorro','emergencia','deudas','acreedores','tarjetas','correcciones','datos']){
  await navegarPrueba(page,ruta);
  assert.deepEqual(await page.locator('[data-pagina]:visible').evaluateAll(es=>es.map(e=>e.dataset.pagina)),[ruta]);
 }
 await page.goBack();assert.equal(await page.locator('#pagina-correcciones').isVisible(),true);
 await page.reload();assert.equal(await page.locator('#pagina-correcciones').isVisible(),true);
 assert.deepEqual(errors,[]);
});
test('dashboard: borrador intacto y selector con teclado y ratón',async t=>{
 const {page}=await abrir(t);
 await page.locator('#referencia-nomina').fill('Borrador conservado');
 const boton=page.locator('#periodo-nomina').locator('..').locator('.boton-select');
 await boton.click();assert.equal(await page.getByRole('listbox').count(),1);
 await page.keyboard.press('End');await page.keyboard.press('Enter');
 const elegido=await page.locator('#periodo-nomina').inputValue();
 assert.equal(await page.getByRole('listbox').count(),0);
 await navegarPrueba(page,'tarjetas');await navegarPrueba(page,'ingresos');
 assert.equal(await page.locator('#referencia-nomina').inputValue(),'Borrador conservado');
 assert.equal(await page.locator('#periodo-nomina').inputValue(),elegido);
 await boton.click();await page.getByRole('option',{name:'Semanal',exact:true}).click();
 assert.equal(await page.locator('#periodo-nomina').inputValue(),'semanal');
});
test('dashboard: móvil sin desbordamiento, menú izquierdo y movimiento reducido',async t=>{
 const {page,errors}=await abrir(t);
 for(const width of [320,390,768,1024]){
  await page.setViewportSize({width,height:844});
  for(const ruta of ['ingresos','destinos','tarjetas','datos']){
   await navegarPrueba(page,ruta);
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true,ruta+' en '+width);
  }
 }
 await page.emulateMedia({reducedMotion:'reduce'});
 await navegarPrueba(page,'ingresos');
 assert.equal(await page.locator('#pagina-ingresos').evaluate(e=>e.getAnimations().length),0);
 assert.deepEqual(errors,[]);
});
test('dashboard: un fondo no muestra otros fondos y vuelve al conjunto',async t=>{
 const page=await prepararGestionPrueba(t);
 await page.evaluate(()=>{crearApartado('Gas','tarjeta','150',0);crearApartado('Internet','tarjeta','200',0);});
 const ids=await page.evaluate(()=>gestion.apartados.map(a=>a.id));
 await navegarPrueba(page,'fondo:'+ids[0]);
 assert.equal(await page.locator('#fondo-'+ids[0]).isVisible(),true);
 assert.equal(await page.locator('#fondo-'+ids[1]).isVisible(),false);
 await navegarPrueba(page,'emergencia');
 assert.equal(await page.locator('#fondo-'+ids[1]).isVisible(),true);
});
test('dashboard: selector obligatorio recibe foco y opciones dinámicas',async t=>{
 const {page}=await abrir(t);
 await navegarPrueba(page,'destinos');
 await page.locator('#nuevo-apartado').evaluate(f=>f.closest('details').open=true);
 const select=page.locator('#nuevo-apartado [name=medio]');
 const boton=select.locator('..').locator('.boton-select');
 await boton.click();await page.keyboard.press('Escape');
 assert.equal(await boton.getAttribute('aria-expanded'),'false');
 await select.evaluate(s=>{s.required=true;s.add(new Option('Prueba dinámica','prueba'));s.value='prueba';s.dispatchEvent(new Event('change',{bubbles:true}));});
 assert.match(await boton.textContent(),/Prueba dinámica/);
 await select.evaluate(s=>{s.disabled=true;});
 await page.waitForFunction(()=>document.querySelector('#nuevo-apartado [name=medio]').nextElementSibling.disabled);
 assert.equal(await boton.isDisabled(),true);
});

test('emergencia: saldo individual, operación global exacta y conservación del ingreso',async t=>{
 const page=await prepararGestionPrueba(t);
 const r=await page.evaluate(()=>{
  crearApartado('Gas','tarjeta','150',0);crearApartado('Internet','efectivo','100',0);
  const [gas,internet]=gestion.apartados.map(a=>a.id);
  aportarBasico(gas,'n1','150','2026-11');gastarApartado(gas,'Recarga','100','2026-11-01');cerrarMesApartado(gas,'2026-11');
  moverEmergencia(gas,'aportacion','10','n1','Extra gas');
  const individual=gestion.apartados.map(saldoEmergencia);
  moverEmergencia('general','aportacion','0.03','n1','Redondeo');
  const antes=gestion.apartados.map(saldoEmergencia);
  moverEmergencia('general','retiro','0.02',null,'Uso general');
  const despues=gestion.apartados.map(saldoEmergencia);
  const copia=crearCopiaLocal();
  return {individual,antes,despues,saldo:calcularResumenFinanciero().ahorroActual,disponible:calcularResumenFinanciero().disponible,copia:!!copia.datos.gestion.apartados[0].emergencia};
 });
 assert.deepEqual(r,{individual:[6000,0],antes:[6002,1],despues:[6000,1],saldo:6001,disponible:183997,copia:true});
 await page.reload();assert.equal(await page.evaluate(()=>calcularResumenFinanciero().ahorroActual),6001);
});

test('emergencia: rechaza sobregiro individual, importación inválida y borrado con historial',async t=>{
 const page=await prepararGestionPrueba(t);
 assert.equal(await page.evaluate(()=>{
  crearApartado('Gas','tarjeta','10',0);crearApartado('Internet','tarjeta','10',0);
  const id=gestion.apartados[0].id;moverEmergencia(id,'aportacion','10','n1','Extra');
  const antes=localStorage.getItem(CLAVE_GUARDADO);let errores=0;
  for(const accion of [()=>moverEmergencia(gestion.apartados[1].id,'retiro','1',null,'Uso'),()=>moverEmergencia('general','retiro','11',null,'Uso'),()=>moverEmergencia(id,'aportacion','2000','n1','Exceso'),()=>borrarGestion('apartado',id)])try{accion();}catch{errores++;}
  const malo=copiar(construirPaquete());malo.gestion.apartados[0].emergencia.push({id:crypto.randomUUID(),tipo:'retiro',montoCentavos:1001,nominaId:null,concepto:'Inválido',fecha:fechaLocalGasto()});
  return errores===4&&!aplicarDatos(malo,true)&&antes===localStorage.getItem(CLAVE_GUARDADO);
 }),true);
});

test('emergencia: fallo de guardado revierte todos los fondos de la operación',async t=>{
 const page=await prepararGestionPrueba(t);
 assert.equal(await page.evaluate(()=>{
  crearApartado('Gas','tarjeta','10',0);crearApartado('Internet','efectivo','10',0);
  const antes=JSON.stringify(gestion),set=Storage.prototype.setItem;let error=false;
  Storage.prototype.setItem=function(){throw new Error('Sin espacio');};
  try{moverEmergencia('general','aportacion','10','n1','Extra');}catch{error=true;}finally{Storage.prototype.setItem=set;}
  return error&&antes===JSON.stringify(gestion);
 }),true);
});

test('emergencia: formulario individual oculta operaciones generales y permite retirar sin ingreso',async t=>{
 const page=await prepararGestionPrueba(t);
 const id=await page.evaluate(()=>{crearApartado('Gas','tarjeta','10',0);const id=gestion.apartados[0].id;moverEmergencia(id,'aportacion','10','n1','Extra');return id;});
 await navegarPrueba(page,'fondo:'+id);
 assert.equal(await page.locator('#movimiento-emergencia-general').isVisible(),false);
 const form=page.locator('#movimiento-emergencia-'+id);await form.evaluate(f=>f.closest('details').open=true);
 await form.locator('[name=tipo]').selectOption({value:'retiro'},{force:true});
 await form.locator('[name=monto]').fill('3.50');await form.locator('[name=concepto]').fill('Reparación');
 await form.locator('button[type=submit]').click();
 assert.equal(await page.evaluate(()=>saldoEmergencia(gestion.apartados[0])),650);
 await navegarPrueba(page,'emergencia');
 assert.equal(await page.locator('#movimiento-emergencia-general').evaluate(f=>!f.closest('details').hidden),true);
});

test('gráficas: movimientos reales sin duplicar reservas ni compras a crédito',async t=>{
 const page=await prepararGestionPrueba(t);
 const r=await page.evaluate(()=>{
  crearApartado('Gas','tarjeta','150',0);const id=gestion.apartados[0].id;
  aportarBasico(id,'n1','150','2026-11');gastarApartado(id,'Gas','100','2026-11-01');cerrarMesApartado(id,'2026-11');
  crearTarjeta('Banco','1000');const tarjeta=gestion.tarjetas[0].id;crearCompra(tarjeta,'Compra','500',1,'2026-11');pagarCompra(tarjeta,gestion.tarjetas[0].compras[0].id,'20','n1','basicos','2026-11-02');
  const datos=datosGraficasGastos();return Object.fromEntries(Object.entries(datos).map(([k,v])=>[k,[...v.values()].reduce((a,b)=>a+b,0)]));
 });
 assert.deepEqual(r,{basicos:10000,ocio:0,deudas:2000,ahorro:5000,otros:0});
 await navegarPrueba(page,'gastos');assert.equal(await page.locator('#graficas-gastos figure').count(),5);
 await page.locator('#periodo-graficas').selectOption('2026-11',{force:true});
 assert.match(await page.locator('#graficas-gastos').textContent(),/Gastos básicos/);
});

test('gráficas: móvil, estados vacíos, crédito y progreso de metas sin errores',async t=>{
 const page=await prepararGestionPrueba(t);const errores=[];page.on('pageerror',e=>errores.push(e.message));
 await page.evaluate(()=>{
  crearApartado('Gas','tarjeta','150',0);crearApartado('Internet','efectivo','100',0);moverEmergencia('general','aportacion','300','n1','Reserva');
  crearTarjeta('Banco','1000');crearCompra(gestion.tarjetas[0].id,'Equipo','250',1,'2026-11');
  guardarMetaAhorro('','Viaje','500');mostrarPanelesMejoras();
 });
 fs.mkdirSync(path.resolve(__dirname,'../test-results'),{recursive:true});
 for(const width of [360,390,1280]){
  await page.setViewportSize({width,height:850});
  for(const ruta of ['emergencia','gastos','tarjetas','ahorro']){
   await navegarPrueba(page,ruta);
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true,ruta+' '+width);
   if(width===390||width===1280)await page.screenshot({path:path.resolve(__dirname,`../test-results/${ruta}-${width}.png`),fullPage:true,animations:"disabled"});
  }
 }
 assert.equal(await page.locator('#lista-metas svg').count(),1);
 await page.emulateMedia({reducedMotion:'reduce'});assert.deepEqual(errores,[]);
});

test('gráficas: la meta refleja aportaciones y retiros, incluso por encima del objetivo',async t=>{
 const {page}=await abrirGastosPrueba(t);
 await page.evaluate(()=>{
  guardarMetaAhorro('','Objetivo','100');const id=mejoras.metas[0].id;
  registrarAhorroVinculado('aportacion','Aporte','200','n1',id,'2026-11-01');
  registrarAhorroVinculado('retiro','Uso','50','',id,'2026-11-02');
 });
 assert.match(await page.locator('#lista-metas .grafica-meta').textContent(),/150.0%/);
 const puntos=await page.locator('#lista-metas polyline').getAttribute('points');
 assert.equal(puntos.split(' ').length,3);
 await page.reload();assert.match(await page.locator('#lista-metas .grafica-meta').textContent(),/150.0%/);
});

test('emergencia: volver a abrir después de retirar restaura el ingreso obligatorio',async t=>{
 const page=await prepararGestionPrueba(t);
 const id=await page.evaluate(()=>{crearApartado('Gas','tarjeta','10',0);const id=gestion.apartados[0].id;moverEmergencia(id,'aportacion','10','n1','Extra');return id;});
 await navegarPrueba(page,'fondo:'+id);
 const form=page.locator('#movimiento-emergencia-'+id);await form.evaluate(f=>f.closest('details').open=true);
 await form.locator('[name=tipo]').selectOption('retiro',{force:true});
 await form.locator('[name=monto]').fill('1');await form.locator('[name=concepto]').fill('Uso');await form.locator('button[type=submit]').click();
 await form.evaluate(f=>f.closest('details').open=true);
 assert.equal(await form.locator('[name=nomina]').isDisabled(),false);
 assert.equal(await form.locator('[name=nomina]').getAttribute('required'),'');
 assert.equal(await form.locator('[name=nomina]').evaluate(e=>e.closest('label').hidden),false);
});

test('emergencia: gráfica de ahorro agrupa cierres y aportaciones por fondo',async t=>{
 const page=await prepararGestionPrueba(t);
 const r=await page.evaluate(()=>{
 crearApartado('Gas','tarjeta','150',0);crearApartado('Internet','efectivo','100',0);
 const [gas,internet]=gestion.apartados.map(a=>a.id);
 aportarBasico(gas,'n1','150','2026-11');gastarApartado(gas,'Gas','100','2026-11-01');cerrarMesApartado(gas,'2026-11');
 moverEmergencia(gas,'aportacion','10','n1','Extra');moverEmergencia(internet,'aportacion','20','n1','Reserva');
 return {fondos:Object.fromEntries(datosGraficasGastos().ahorro),saldo:calcularResumenFinanciero().ahorroActual};
 });
 assert.deepEqual(r,{fondos:{'Emergencia Gas':6000,'Emergencia Internet':2000},saldo:8000});
});

test('instalación: diagnóstico de solo lectura muestra versión y validez de copia',async t=>{
 const {page}=await abrir(t);
 await page.waitForFunction(()=>document.querySelector('#estado-offline').dataset.listo==='true');
 const antes=await page.evaluate(()=>localStorage.getItem(CLAVE_GUARDADO));
 await navegarPrueba(page,'datos');
 await page.locator('#panel-dispositivo details > summary').click();
 await page.locator('#comprobar-dispositivo').click();
 await page.waitForFunction(()=>!document.getElementById('comprobar-dispositivo').disabled);
 assert.equal(await page.locator('#diagnostico-dispositivo li').count(),5);
 assert.match(await page.locator('#diagnostico-dispositivo').textContent(),/Registros válidos para exportar/);
 assert.match(await page.locator('#version-app').textContent(),/2026-11-28-destinos-1.1.4/);
 assert.equal(await page.evaluate(()=>localStorage.getItem(CLAVE_GUARDADO)),antes);
});
test('instalación: diagnóstico detecta archivos ausentes sin borrar registros',async t=>{
 const {page}=await abrir(t);
 await page.waitForFunction(()=>document.querySelector('#estado-offline').dataset.listo==='true');
 const antes=await page.evaluate(()=>localStorage.getItem(CLAVE_GUARDADO));
 await page.evaluate(async()=>{for(const k of await caches.keys())if(k.startsWith('mis-finanzas-app:')){const c=await caches.open(k);await c.delete(new URL('css/dashboard.css',location.href).href);}});
 await page.evaluate(()=>comprobarDispositivo());
 assert.match(await page.locator('#diagnostico-dispositivo').textContent(),/Preparación incompleta/);
 assert.equal(await page.evaluate(()=>localStorage.getItem(CLAVE_GUARDADO)),antes);
});
test('instalación: guía PDF enlazada y descarga identificable',async t=>{
 const {page}=await abrir(t);
 await navegarPrueba(page,'datos');await page.locator('#panel-dispositivo details > summary').click();
 const enlace=page.getByRole('link',{name:'Descargar guía de instalación y pruebas (PDF)'});
 assert.match(await enlace.getAttribute('href'),/guia-instalacion-y-pruebas.pdf$/);
 const [descarga]=await Promise.all([page.waitForEvent('download'),enlace.click()]);
 assert.equal(descarga.suggestedFilename(),'guia-instalacion-y-pruebas.pdf');
});


test('cuentas: transferencia exacta, reversión única y recarga',async t=>{
 const {page}=await abrir(t);
 const result=await page.evaluate(()=>{
  const fecha=fechaLocalGasto();crearCuentaLocal('Banco','debito','1000',fecha);crearCuentaLocal('Cartera','efectivo','0',fecha);
  const [a,b]=gestion.cartera.cuentas,antes=JSON.stringify(nominas);
  transferirCuentas(a.id,b.id,'250.01',fecha,'Retiro','operacion-1');
  const saldos=[...saldosCuentas().values()];
  let duplicado=false;try{transferirCuentas(a.id,b.id,'250.01',fecha,'Retiro','operacion-1');}catch{duplicado=true;}
  revertirTransferencia('operacion-1');let dobleReversion=false;try{revertirTransferencia('operacion-1');}catch{dobleReversion=true;}
  return {saldos,duplicado,dobleReversion,final:[...saldosCuentas().values()],sinIngresos:antes===JSON.stringify(nominas),movimientos:gestion.cartera.movimientos.length};
 });
 assert.deepEqual(result,{saldos:[74999,25001],duplicado:true,dobleReversion:true,final:[100000,0],sinIngresos:true,movimientos:2});
 await page.reload();assert.deepEqual(await page.evaluate(()=>[...saldosCuentas().values()]),[100000,0]);
});
test('cuentas: bloquea sobregiro, misma cuenta, fecha futura y datos corruptos',async t=>{
 const {page}=await abrir(t);
 assert.equal(await page.evaluate(()=>{
  const fecha=fechaLocalGasto();crearCuentaLocal('Banco','debito','100',fecha);crearCuentaLocal('Efectivo','efectivo','0',fecha);
  const [a,b]=gestion.cartera.cuentas,antes=JSON.stringify(gestion);
  const acciones=[()=>transferirCuentas(a.id,b.id,'101',fecha,'Exceso','exceso'),()=>transferirCuentas(a.id,a.id,'1',fecha,'Igual','igual'),()=>transferirCuentas(a.id,b.id,'1','2999-01-01','Futuro','futuro'),()=>crearCuentaLocal('banco','debito','0',fecha),()=>archivarCuentaLocal(a.id),()=>borrarCuentaLocal(a.id)];
  for(const fn of acciones){let fallo=false;try{fn();}catch{fallo=true;}if(!fallo||JSON.stringify(gestion)!==antes)return false;}
  const copia=crearCopiaLocal();copia.datos.gestion.cartera.cuentas[0].saldoInicialCentavos=-1;
  return !aplicarDatos(copia.datos,true)&&JSON.stringify(gestion)===antes;
 }),true);
});
test('cuentas: conciliación con saldo esperado, archivo y recuperación de copia',async t=>{
 const {page}=await abrir(t);
 const copia=await page.evaluate(()=>{
  const fecha=fechaLocalGasto();crearCuentaLocal('Cartera','efectivo','10',fecha);
  const id=gestion.cartera.cuentas[0].id;
  conciliarCuenta(id,'0',fecha,'Conteo de efectivo',1000,'ajuste-1');
  let desactualizado=false;try{conciliarCuenta(id,'8',fecha,'Borrador antiguo',1000,'ajuste-2');}catch{desactualizado=true;}
  if(!desactualizado)throw Error('Aceptó saldo desactualizado');
  archivarCuentaLocal(id);return crearCopiaLocal();
 });
 await page.evaluate(c=>restaurarCopiaLocal(c),copia);await page.reload();
 assert.deepEqual(await page.evaluate(()=>gestion.cartera),copia.datos.gestion.cartera);
});
test('cuentas: escritura fallida conserva ambos saldos y el historial',async t=>{
 const {page}=await abrir(t);
 assert.equal(await page.evaluate(()=>{
  const fecha=fechaLocalGasto();crearCuentaLocal('Banco','debito','100',fecha);crearCuentaLocal('Efectivo','efectivo','0',fecha);
  const [a,b]=gestion.cartera.cuentas,antes=JSON.stringify(gestion),guardado=localStorage.getItem(CLAVE_GUARDADO),set=Storage.prototype.setItem;
  Storage.prototype.setItem=()=>{throw Error('Sin espacio');};let fallo=false;
  try{transferirCuentas(a.id,b.id,'10',fecha,'Retiro','fallida');}catch{fallo=true;}finally{Storage.prototype.setItem=set;}
  return fallo&&JSON.stringify(gestion)===antes&&localStorage.getItem(CLAVE_GUARDADO)===guardado;
 }),true);
});
test('cuentas: copia antigua inicia vacía sin convertir nóminas',async t=>{
 const {page}=await abrir(t);
 assert.equal(await page.evaluate(()=>{
  const copia=crearCopiaLocal();delete copia.datos.gestion.cartera;
  const ingresos=JSON.stringify(copia.datos.nominas);restaurarCopiaLocal(copia);
  return gestion.cartera.cuentas.length===0&&gestion.cartera.movimientos.length===0&&JSON.stringify(nominas)===ingresos;
 }),true);
});
test('cuentas: formulario móvil, transferencia y borrado total',async t=>{
 const {page,errors}=await abrir(t);await page.setViewportSize({width:360,height:800});
 await navegarPrueba(page,'cuentas');
 await page.locator('#nueva-cuenta').evaluate(f=>f.closest('details').open=true);
 await page.locator('#nueva-cuenta [name=nombre]').fill('Mi efectivo');
 await page.locator('#nueva-cuenta [name=saldo]').fill('100');
 await page.locator('#nueva-cuenta button[type=submit]').click();
 await page.evaluate(()=>crearCuentaLocal('Banco','debito','0',fechaLocalGasto()));
 await page.locator('#transferir-cuentas').evaluate(f=>{
  f.closest('details').open=true;
  f.elements.origen.value=gestion.cartera.cuentas[0].id;f.elements.destino.value=gestion.cartera.cuentas[1].id;
  f.dispatchEvent(new Event('change',{bubbles:true}));
 });
 await page.locator('#transferir-cuentas [name=monto]').fill('25');
 await page.locator('#transferir-cuentas button[type=submit]').click();
 assert.deepEqual(await page.evaluate(()=>[...saldosCuentas().values()]),[7500,2500]);
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
 assert.equal(await page.locator('[data-pagina]:visible').count(),1);
 await (await controlPrueba(page,'#gestionar-datos')).click();
 await Promise.all([page.waitForEvent('load'),borrarTodoEnPrueba(page)]);
 assert.deepEqual(await page.evaluate(()=>gestion.cartera),{version:1,cuentas:[],movimientos:[]});
 assert.deepEqual(errors,[]);
});


async function prepararMontosPrueba(page,total='123456.78'){
 await page.evaluate(total=>{
  campoReferenciaNomina.value='Recibo por montos';campoNetoNomina.value=total;campoPeriodoNomina.value='quincenal';
  document.getElementById('fecha-nomina').value=fechaLocalGasto();
  actualizarVistaPreviaNomina();const r=document.querySelector('[name=modalidad-nomina][value=montos]');r.checked=true;r.dispatchEvent(new Event('change',{bubbles:true}));
  document.querySelectorAll('#porcentajes-nomina input').forEach((el,i)=>{el.value=i===0?'123450':i===1?'6.78':'0';el.dispatchEvent(new Event('input',{bubbles:true}));});
 },total);
}
test('reparto 1.1.4: montos exactos, porcentajes y copia tras recarga',async t=>{
 const {page,errors}=await abrir(t);await prepararMontosPrueba(page);
 assert.equal(await page.locator('#confirmar-nomina').isDisabled(),false);
 const datos=await page.evaluate(()=>{
  const antes=leerRepartoNomina();registrarNomina({preventDefault(){}});
  return {antes,n:nominas.at(-1),copia:crearCopiaLocal()};
 });
 assert.deepEqual(datos.n.reparto.map(c=>c.montoCentavos),[12345000,678,0,0]);
 assert.equal(datos.n.modalidad,'montos');assert.equal(datos.n.reparto.reduce((s,c)=>s+Math.round(c.porcentaje*100),0),10000);
 await page.reload();assert.deepEqual(await page.evaluate(()=>nominas.at(-1)),datos.n);
 await page.evaluate(c=>restaurarCopiaLocal(c),datos.copia);
 assert.deepEqual(await page.evaluate(()=>nominas.at(-1)),datos.n);assert.deepEqual(errors,[]);
});
test('reparto 1.1.4: vista parcial y exceso bloquean registro',async t=>{
 const {page}=await abrir(t);await prepararMontosPrueba(page,'200000');
 assert.equal(await page.locator('#confirmar-nomina').isDisabled(),true);
 assert.equal(await page.locator('#vista-previa-nomina tr').count(),4);
 assert.match(await page.locator('#aviso-nomina').textContent(),/Por asignar/);
 await page.locator('#neto-nomina').fill('100000');
 assert.match(await page.locator('#aviso-nomina').textContent(),/Exceso/);
 assert.equal(await page.locator('#confirmar-nomina').isDisabled(),true);
 await page.locator('#porcentaje-nomina-0').fill('-1');
 assert.equal(await page.locator('#confirmar-nomina').isDisabled(),true);
});
test('reparto 1.1.4: alternar conserva borradores y restablece porcentajes',async t=>{
 const {page}=await abrir(t);await prepararMontosPrueba(page);
 const antes=await page.locator('#porcentaje-nomina-0').inputValue();
 await page.locator('[name=modalidad-nomina][value=porcentajes]').check();
 assert.equal(await page.locator('#confirmar-nomina').isDisabled(),false);
 await page.locator('[name=modalidad-nomina][value=montos]').check();
 assert.equal(await page.locator('#porcentaje-nomina-0').inputValue(),antes);
 await page.locator('#usar-categorias-nomina').click();
 assert.equal(await page.evaluate(()=>modalidadNomina),'porcentajes');
});
test('reparto 1.1.4: corrección conserva montos y rechaza copia alterada',async t=>{
 const {page}=await abrir(t);await prepararMontosPrueba(page);
 assert.equal(await page.evaluate(()=>{
  registrarNomina({preventDefault(){}});const n=nominas.at(-1),antes=JSON.stringify(n.reparto);
  editarIngreso(n.id,{referencia:'Referencia corregida',monto:'123456.78',fecha:fechaLocalGasto(),periodo:'mensual'},'Corrección de referencia',JSON.stringify(n));
  const nuevo=nominas.at(-1);if(JSON.stringify(nuevo.reparto)!==antes||nuevo.modalidad!=='montos')return false;
  const copia=crearCopiaLocal();copia.datos.nominas.at(-1).reparto[0].montoCentavos++;
  return !aplicarDatos(copia.datos,true);
 }),true);
});
test('reparto 1.1.4: fallo de guardado conserva el borrador por montos',async t=>{
 const {page}=await abrir(t);await prepararMontosPrueba(page);
 assert.equal(await page.evaluate(()=>{
  const cuantos=nominas.length,set=Storage.prototype.setItem;
  Storage.prototype.setItem=()=>{throw Error('Sin espacio');};try{registrarNomina({preventDefault(){}});}finally{Storage.prototype.setItem=set;}
  return nominas.length===cuantos&&modalidadNomina==='montos'&&document.getElementById('porcentaje-nomina-0').value==='123450';
 }),true);
});
test('reparto 1.1.4: móvil y contacto visible',async t=>{
 const {page}=await abrir(t);await page.setViewportSize({width:360,height:800});await prepararMontosPrueba(page);
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
 assert.match(await page.locator('.pie-contacto').textContent(),/1.1.4/);
 assert.equal(await page.locator('.pie-contacto a').getAttribute('href'),'mailto:segundodiana37@gmail.com?subject=Reporte%20de%20error%20-%20Mis%20finanzas%201.1.4');
});


test('pagos: liquidar desde Deudas generales conserva el estado tras recarga',async t=>{
 const {page}=await abrir(t);
 await page.evaluate(()=>registrarApartadoConNomina('deuda','d1','100'));
 await navegarPrueba(page,'deudas');
 await page.locator('#deuda-para-liquidar').selectOption('d1',{force:true});
 await page.locator('#pagos-deudas').getByRole('button',{name:'Liquidar deuda',exact:true}).click();
 assert.equal(await page.evaluate(()=>deudas[0].liquidada),true);
 assert.match(await page.locator('#detalle-pago-deuda').textContent(),/Liquidada/);
 const before=await page.evaluate(()=>historialCorrecciones.length);
 await page.evaluate(()=>liquidarDeuda('d1'));
 assert.equal(await page.evaluate(()=>historialCorrecciones.length),before);
 assert.equal(await page.evaluate(()=>calcularResumenFinanciero().disponible),90000);
 await page.reload();assert.equal(await page.evaluate(()=>deudas[0].liquidada),true);
});
test('pagos: fondo completo se asigna antes de liquidar',async t=>{
 const {page}=await abrir(t,true);await page.evaluate(()=>registrarApartadoGrupo('g1','100'));
 await navegarPrueba(page,'deudas');await page.locator('#deuda-para-liquidar').selectOption('d1',{force:true});
 const pagar=page.locator('#pagos-deudas').getByRole('button',{name:'Liquidar deuda',exact:true});
 assert.equal(await pagar.isDisabled(),true);
 await page.getByRole('button',{name:'Asignar fondo completo del grupo',exact:true}).click();
 assert.equal(await pagar.isDisabled(),false);await pagar.click();
 await page.reload();assert.equal(await page.evaluate(()=>deudas[0].liquidada),true);
});
test('devolución: parcial devuelve al disponible y permite reasignar',async t=>{
 const {page}=await abrir(t);
 const result=await page.evaluate(()=>{
  registrarApartadoConNomina('deuda','d1','50');
  const id=deudas[0].aportacionesNomina[0].id;
  const ok=devolverApartadoDisponible(id,'20');
  const disponible=calcularResumenFinanciero().disponible,visible=disponibleOrigen.textContent,reserva=calcularReservaDeuda(deudas[0]);
  registrarApartadoConNomina('deuda','d1','20');
  return {ok,disponible,visible,reserva,final:calcularResumenFinanciero().disponible};
 });
 assert.equal(result.ok,true);assert.equal(result.disponible,97000);assert.equal(result.reserva,3000);assert.match(result.visible,/970/);assert.equal(result.final,95000);
 await page.reload();assert.equal(await page.evaluate(()=>calcularResumenFinanciero().disponible),95000);
});
test('devolución: exceso, pago confirmado y fallo de escritura no liberan dinero',async t=>{
 const {page}=await abrir(t);
 assert.equal(await page.evaluate(()=>{
  registrarApartadoConNomina('deuda','d1','100');const id=deudas[0].aportacionesNomina[0].id,antes=JSON.stringify(deudas);
  if(devolverApartadoDisponible(id,'101')||JSON.stringify(deudas)!==antes)return false;
  const set=Storage.prototype.setItem;Storage.prototype.setItem=()=>{throw Error('Sin espacio');};let ok;
  try{ok=devolverApartadoDisponible(id,'25');}finally{Storage.prototype.setItem=set;}
  if(ok||JSON.stringify(deudas)!==antes)return false;
  liquidarDeuda('d1');return !devolverApartadoDisponible(id,'25')&&calcularResumenFinanciero().disponible===90000;
 }),true);
});
test('devolución: gastos básicos solo permite devolver lo no gastado',async t=>{
 const page=await prepararGestionPrueba(t);
 assert.equal(await page.evaluate(()=>{
  crearApartado('Gas','tarjeta','150',0);const id=gestion.apartados[0].id;
  aportarBasico(id,'n1','150','2026-11');gastarApartado(id,'Gas','50','2026-11-26');
  const aporte=gestion.apartados[0].aportes[0].id;let rechazado=false;try{devolverBasicoDisponible(id,aporte,'101');}catch{rechazado=true;}
  if(!rechazado)return false;devolverBasicoDisponible(id,aporte,'100');
  return gestion.apartados[0].aportes[0].montoCentavos===5000&&calcularResumenFinanciero().disponible===195000;
 }),true);
 await page.reload();assert.equal(await page.evaluate(()=>calcularResumenFinanciero().disponible),195000);
});
test('devolución: confirmar Sí/No y mantener el saldo en móvil',async t=>{
 const {page,errors}=await abrir(t);await page.evaluate(()=>registrarApartadoConNomina('deuda','d1','50'));await page.setViewportSize({width:360,height:800});await navegarPrueba(page,'deudas');
 const clave=await page.evaluate(()=>'deuda:'+deudas[0].aportacionesNomina[0].id);
 await page.locator('#apartado-devolver').selectOption(clave,{force:true});await page.locator('#monto-devolver').fill('20');
 await page.getByRole('button',{name:'Devolver al disponible',exact:true}).click();await page.getByRole('button',{name:'No',exact:true}).click();
 assert.equal(await page.evaluate(()=>calcularResumenFinanciero().disponible),95000);
 await page.getByRole('button',{name:'Devolver al disponible',exact:true}).click();await page.getByRole('button',{name:'Sí',exact:true}).click();
 await page.waitForFunction(()=>calcularResumenFinanciero().disponible===97000);
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);assert.deepEqual(errors,[]);
});


//Registro mediante el botón real: validación visible en móvil
for (const modalidad of ['montos', 'porcentajes']) {
 test('registro móvil: campos incompletos y guardado real por ' + modalidad, async t => {
  const { page, errors } = await abrir(t);
  await page.setViewportSize({ width: 390, height: 844 });
  await navegarPrueba(page, 'ingresos');
  await prepararMontosPrueba(page);
  if (modalidad === 'porcentajes') await page.locator('[name=modalidad-nomina][value=porcentajes]').check();
  const inicial = await page.evaluate(() => nominas.length);
  await page.locator('#referencia-nomina').fill('');
  await page.locator('#confirmar-nomina').click();
  assert.equal(await page.evaluate(() => nominas.length), inicial);
  assert.match(await page.locator('#mensaje-nomina').textContent(), /referencia.*Completa/i);
  assert.equal(await page.locator('#referencia-nomina').getAttribute('aria-invalid'), 'true');
  assert.equal(await page.locator('#mensaje-nomina').isVisible(), true);
  await page.locator('#referencia-nomina').fill('Registro real ' + modalidad);
  await page.locator('#fecha-nomina').fill('');
  await page.locator('#confirmar-nomina').click();
  assert.equal(await page.evaluate(() => nominas.length), inicial);
  assert.match(await page.locator('#mensaje-nomina').textContent(), /Fecha.*Completa/i);
  await page.locator('#fecha-nomina').fill('2026-11-27');
  await page.locator('#confirmar-nomina').click();
  assert.match(await page.locator('#mensaje-nomina').textContent(), /Pago y reparto registrados/);
  assert.equal(await page.evaluate(() => nominas.length), inicial + 1);
  const guardado = await page.evaluate(() => nominas.at(-1));
  assert.equal(guardado.montoCentavos, 12345678);
  assert.equal(guardado.reparto.reduce((s, c) => s + c.montoCentavos, 0), 12345678);
  if (modalidad === 'montos') assert.deepEqual(guardado.reparto.map(c => c.montoCentavos), [12345000, 678, 0, 0]);
  await page.reload();
  assert.deepEqual(await page.evaluate(() => nominas.at(-1)), guardado);
  assert.equal(await page.evaluate(() => guardadoHabilitado), true);
  assert.deepEqual(errors, []);
 });
}

test('registro por montos: el botón informa de un guardado fallido y permite reintentar', async t => {
 const { page, errors } = await abrir(t);
 await prepararMontosPrueba(page);
 await page.evaluate(() => {
  window.setItemPrueba = Storage.prototype.setItem;
  Storage.prototype.setItem = function () { throw new DOMException('Sin espacio', 'QuotaExceededError'); };
 });
 await page.locator('#confirmar-nomina').click();
 assert.match(await page.locator('#mensaje-nomina').textContent(), /No se pudo guardar el ingreso/);
 assert.equal(await page.evaluate(() => nominas.length), 1);
 assert.equal(await page.locator('#porcentaje-nomina-0').inputValue(), '123450');
 await page.evaluate(() => { Storage.prototype.setItem = window.setItemPrueba; });
 await page.locator('#confirmar-nomina').click();
 assert.match(await page.locator('#mensaje-nomina').textContent(), /Pago y reparto registrados/);
 assert.equal(await page.evaluate(() => nominas.length), 2);
 await page.reload();
 assert.equal(await page.evaluate(() => nominas.length), 2);
 assert.deepEqual(errors, []);
});


//Retiros con destino: sin duplicar los ingresos
async function prepararRetiroGestor(page,meta=false) {
 await page.evaluate(meta=>{
  const d=crearDatosIniciales();
  d.nominas=[{version:1,id:'n-retiro',referencia:'Origen ahorro',periodo:'mensual',montoCentavos:100000,
   reparto:repartirNomina(100000,[{id:'ahorro',nombre:'Ahorro',porcentaje:100}])}];
  if(!aplicarDatos(d)||!guardar())throw Error('Preparación');
  if(meta)guardarMetaAhorro('','Meta de prueba','800');
  const id=meta?mejoras.metas[0].id:'';
  if(!registrarAhorroVinculado('aportacion','Reserva','500','n-retiro',id))throw Error('Aporte');
 },meta);
}
for(const destino of ['basicos','ocio','deudas','ahorro']){
 test('retiro a '+destino+': saldo, ingreso, copia y anulación',async t=>{
  const {page,errors}=await abrir(t);await prepararRetiroGestor(page,true);
  const antes=await page.evaluate(()=>calcularResumenFinanciero());
  assert.equal(await page.evaluate(destino=>registrarAhorroVinculado('retiro','Destino nuevo','123.45','',mejoras.metas[0].id,fechaLocalGasto(),destino),destino),true);
  const result=await page.evaluate(destino=>({
   saldo:calcularSaldoAhorro(movimientosAhorros),meta:saldosMetas().get(mejoras.metas[0].id),
   disponible:calcularDisponibleCategoria(nominas[0],destino,obtenerCompromisosNomina()).disponibleCentavos,
   ingresos:calcularResumenFinanciero().ingresos,copia:crearCopiaLocal()
  }),destino);
  assert.equal(result.saldo,37655);assert.equal(result.meta,37655);
  assert.equal(result.disponible,destino==='ahorro'?62345:12345);assert.equal(result.ingresos,antes.ingresos);
  await page.reload();
  assert.equal(await page.evaluate(()=>guardadoHabilitado),true);
  await page.evaluate(c=>restaurarCopiaLocal(c),result.copia);
  assert.equal(await page.evaluate(()=>anularMovimientoAhorro(movimientosAhorros.at(-1).id,'Revertir prueba')),true);
  assert.equal(await page.evaluate(()=>calcularSaldoAhorro(movimientosAhorros)),50000);
  assert.equal(await page.evaluate(()=>calcularResumenFinanciero().disponible),50000);
  assert.deepEqual(errors,[]);
 });
}
test('retiro: gastar el destino impide anular y no permite retirar dos veces',async t=>{
 const {page}=await abrir(t);await prepararRetiroGestor(page);
 const result=await page.evaluate(()=>{
  const retiro=registrarAhorroVinculado('retiro','Para gasto','500','','',fechaLocalGasto(),'basicos');
  const id=movimientosAhorros.at(-1).id;
  agregarCategoriaGasto('Casa','basicos');
  const gasto=registrarGastoBasico({nominaId:'n-retiro',categoriaId:'basicos',subcategoriaId:categoriasGastos[0].id,
   concepto:'Gas',fecha:fechaLocalGasto(),monto:'100'});
  const copia=JSON.stringify(construirPaquete());
  const anular=anularMovimientoAhorro(id,'Ya usado');
  const repetir=registrarAhorroVinculado('retiro','Otra vez','1','','',fechaLocalGasto(),'ocio');
  return {retiro,gasto,anular,repetir,igual:copia===JSON.stringify(construirPaquete())};
 });
 assert.deepEqual(result,{retiro:true,gasto:true,anular:false,repetir:false,igual:true});
});
test('retiro: varios ingresos y fallo de almacenamiento revierten toda la operación',async t=>{
 const {page}=await abrir(t);await prepararRetiroGestor(page);
 const result=await page.evaluate(()=>{
  nominas.push({...copiar(nominas[0]),id:'n-2',referencia:'Segundo origen'});guardar();
  registrarAhorroVinculado('aportacion','Segundo aporte','100','n-2');
  const antes=JSON.stringify(construirPaquete()),original=Storage.prototype.setItem;
  Storage.prototype.setItem=function(){throw new DOMException('Sin espacio','QuotaExceededError');};
  let fallo;try{fallo=registrarAhorroVinculado('retiro','Retiro combinado','550','','',fechaLocalGasto(),'ocio');}
  finally{Storage.prototype.setItem=original;}
  const igual=JSON.stringify(construirPaquete())===antes;
  const ok=registrarAhorroVinculado('retiro','Retiro combinado','550','','',fechaLocalGasto(),'ocio');
  return {fallo,igual,ok,partes:movimientosAhorros.at(-1).reasignaciones.map(r=>r.montoCentavos),
   saldo:calcularSaldoAhorro(movimientosAhorros),ingresos:calcularResumenFinanciero().ingresos};
 });
 assert.deepEqual(result,{fallo:false,igual:true,ok:true,partes:[50000,5000],saldo:5000,ingresos:200000});
});
test('retiro: ahorro anterior y retiros externos conservan su significado',async t=>{
 const {page}=await abrir(t);await prepararRetiroGestor(page);
 const result=await page.evaluate(()=>{
  registrarAhorroVinculado('retiro','Retiro externo anterior','400','','',fechaLocalGasto());
  const imposible=registrarAhorroVinculado('retiro','Excede remanente','101','','',fechaLocalGasto(),'ocio');
  const posible=registrarAhorroVinculado('retiro','Remanente','100','','',fechaLocalGasto(),'ocio');
  const saldo=calcularSaldoAhorro(movimientosAhorros);
  const d=crearDatosIniciales();d.movimientosAhorros=[{tipo:'aportacion',concepto:'Anterior',montoCentavos:20000}];aplicarDatos(d);guardar();
  const sinOrigen=registrarAhorroVinculado('retiro','Sin origen','100','','',fechaLocalGasto(),'basicos');
  const externo=registrarAhorroVinculado('retiro','Externo','100','','',fechaLocalGasto(),'externo');
  return {imposible,posible,saldo,sinOrigen,externo};
 });
 assert.deepEqual(result,{imposible:false,posible:true,saldo:0,sinOrigen:false,externo:true});
});
test('retiro móvil: exige destino y confirma el gestor con el botón real',async t=>{
 const {page,errors}=await abrir(t);await prepararRetiroGestor(page);
 await page.setViewportSize({width:390,height:844});await navegarPrueba(page,'ahorro');
 await page.locator('#tipo-movimiento-ahorro').selectOption('retiro');
 assert.equal(await page.locator('#ahorro-destino-retiro').getAttribute('required'),'');
 await page.locator('#formulario-ahorro button[type=submit]').click();
 assert.match(await page.locator('#mensaje-ahorro').textContent(),/Destino del retiro/);
 assert.equal(await page.evaluate(()=>calcularSaldoAhorro(movimientosAhorros)),50000);
 await page.locator('#ahorro-destino-retiro').selectOption('basicos');
 await page.locator('#concepto-ahorro').fill('Retiro desde móvil');
 await page.locator('#monto-ahorro').fill('100');
 await page.locator('#formulario-ahorro button[type=submit]').click();
 assert.match(await page.locator('#mensaje-ahorro').textContent(),/Dinero disponible/);
 assert.equal(await page.evaluate(()=>calcularSaldoAhorro(movimientosAhorros)),40000);
 assert.equal(await page.evaluate(()=>calcularResumenFinanciero().ingresos),100000);
 assert.deepEqual(errors,[]);
});
test('tema: Acreedores oscuro, iconos y tasa persistente sin ganancias ficticias',async t=>{
 const {page}=await abrir(t);
 await navegarPrueba(page,'acreedores');
 assert.equal(await page.locator('.grupo-deudas').first().evaluate(e=>getComputedStyle(e).backgroundColor),'rgb(18, 27, 45)');
 assert.ok(await page.locator('[data-ruta=acreedores]').getAttribute('data-icono'));
 const result=await page.evaluate(()=>{
  crearApartado('Gas','tarjeta','150','12');
  const id=gestion.apartados[0].id,antes=calcularResumenFinanciero();
  cambiarTasaApartado(id,'15');
  return {id,antes,despues:calcularResumenFinanciero(),tasa:gestion.apartados[0].tasa,proyeccion:proyectarApartado(10000,15)};
 });
 assert.equal(result.tasa,15);assert.equal(result.proyeccion,11500);assert.deepEqual(result.antes,result.despues);
 await page.reload();assert.equal(await page.evaluate(()=>gestion.apartados[0].tasa),15);
});

test('retiro: una copia manipulada no puede reutilizar aportes ni cambiar de meta',async t=>{
 const {page}=await abrir(t);await prepararRetiroGestor(page,true);
 const result=await page.evaluate(()=>{
  registrarAhorroVinculado('retiro','Retiro','400','',mejoras.metas[0].id,fechaLocalGasto(),'basicos');
  const base=construirPaquete(),antes=JSON.stringify(base);
  const probar=fn=>{const d=copiar(base);fn(d);return aplicarDatos(d,true);};
  return {
   duplicado:probar(d=>d.movimientosAhorros.at(-1).reasignaciones.push(copiar(d.movimientosAhorros.at(-1).reasignaciones[0]))),
   origenAnulado:probar(d=>d.movimientosAhorros[0].anulacion={motivo:'Falso',fecha:new Date().toISOString()}),
   metaDistinta:probar(d=>d.mejoras.destinosAhorro=d.mejoras.destinosAhorro.filter(a=>a.movimientoId!==d.movimientosAhorros.at(-1).id)),
   sinMetadatos:probar(d=>delete d.mejoras),
   intacto:antes===JSON.stringify(construirPaquete())
  };
 });
 assert.deepEqual(result,{duplicado:false,origenAnulado:false,metaDistinta:false,sinMetadatos:false,intacto:true});
});
