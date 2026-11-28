let ultimoErrorAhorro = "";
//Origen y correcciones del ahorro
function limpiarRegistroAhorro(lista = []) {
    if (!Array.isArray(lista)) return null;
    let saldo = 0;
    const ids = new Set(), resultado = [];
    for (const m of lista) {
        if (!m || !["aportacion", "retiro"].includes(m.tipo) ||
            typeof m.concepto !== "string" || !m.concepto.trim() || m.concepto.trim().length > 80 ||
            !Number.isSafeInteger(m.montoCentavos) || m.montoCentavos <= 0) return null;
        const limpio = { tipo: m.tipo, concepto: m.concepto.trim(), montoCentavos: m.montoCentavos };
        if (m.id !== undefined) {
            if (typeof m.id !== "string" || !m.id.trim() || ids.has(m.id)) return null;
            ids.add(m.id); limpio.id = m.id;
        }
        if (m.origenNomina !== undefined) {
            const o = m.origenNomina;
            if (m.tipo !== "aportacion" || !m.id || !o || typeof o.nominaId !== "string" ||
                !o.nominaId.trim() || o.categoriaId !== "ahorro") return null;
            limpio.origenNomina = { nominaId: o.nominaId, categoriaId: "ahorro" };
        }
        if (m.reasignaciones !== undefined) {
            if (m.tipo !== "retiro" || !m.id || !Array.isArray(m.reasignaciones) || !m.reasignaciones.length) return null;
            const vistos = new Set();
            let total = 0;
            limpio.reasignaciones = [];
            for (const r of m.reasignaciones) {
                const origen = resultado.find(a => a.id === r?.aportacionId);
                if (!origen?.origenNomina || !["basicos","ocio","deudas","ahorro"].includes(r.categoriaId) ||
                    !Number.isSafeInteger(r.montoCentavos) || r.montoCentavos <= 0 || vistos.has(r.aportacionId)) return null;
                vistos.add(r.aportacionId);
                total += r.montoCentavos;
                limpio.reasignaciones.push({aportacionId:r.aportacionId,categoriaId:r.categoriaId,montoCentavos:r.montoCentavos});
            }
            if (!Number.isSafeInteger(total) || total !== m.montoCentavos) return null;
        }
        if (m.anulacion !== undefined) {
            const a = m.anulacion;
            if (!m.id || !a || typeof a.motivo !== "string" || !a.motivo.trim() ||
                a.motivo.trim().length > 240 || typeof a.fecha !== "string" ||
                !Number.isFinite(Date.parse(a.fecha))) return null;
            limpio.anulacion = { motivo: a.motivo.trim(), fecha: a.fecha };
        }
        if (!limpio.anulacion) saldo += m.tipo === "aportacion" ? m.montoCentavos : -m.montoCentavos;
        if (!Number.isSafeInteger(saldo) || saldo < 0) return null;
        resultado.push(limpio);
    }
    return resultado;
}

function compromisosAhorro(lista = movimientosAhorros) {
    const devueltos = new Map();
    for (const m of lista.filter(m => !m.anulacion)) for (const r of m.reasignaciones ?? []) {
        devueltos.set(r.aportacionId, (devueltos.get(r.aportacionId) ?? 0) + r.montoCentavos);
    }
    return lista.filter(m => m.origenNomina && !m.anulacion).map(m => ({
        id: m.id, ...m.origenNomina, montoCentavos: m.montoCentavos - (devueltos.get(m.id) ?? 0)
    })).filter(m => m.montoCentavos !== 0);
}

function validarOrigenAhorro(lista, pagos) {
    return lista.every(m => (!m.origenNomina || pagos.some(n => n.id === m.origenNomina.nominaId &&
        n.reparto.some(c => c.id === m.origenNomina.categoriaId))) &&
        (m.reasignaciones ?? []).every(r => {
            const aporte = lista.find(a => a.id === r.aportacionId);
            return pagos.some(n => n.id === aporte?.origenNomina?.nominaId && n.reparto.some(c => c.id === r.categoriaId));
        }));
}

function guardarCambioAhorro(lista) {
    if (!guardadoHabilitado || reinicioDetectado) return false;
    const limpia = limpiarRegistroAhorro(lista);
    if (!limpia || !validarOrigenAhorro(limpia, nominas) ||
        !validarDisponibilidadCompleta(nominas, deudas, gruposDeudas, gastosBasicos, limpia)) return false;
    const anterior = movimientosAhorros;
    movimientosAhorros = limpia;
    if (!guardar()) { movimientosAhorros = anterior; mostrarAhorro(); actualizarOrigenAhorro(); return false; }
    mostrarAhorro(); mostrarHistorialNominas(); mostrarDisponibleOrigen();
    return true;
}

function registrarAhorroVinculado(tipo, concepto, monto, nominaId, metaId = "", fecha = fechaLocalGasto(), destinoRetiro = "") {
    ultimoErrorAhorro = "";
    const centavos = convertirPesosACentavos(monto);
    if (centavos === null || !["aportacion", "retiro"].includes(tipo) || !fechaGastoValida(fecha)) return false;
    const movimiento = { id: generarId([...obtenerCompromisosNomina().map(m => m.id),
        ...movimientosAhorros.map(m => m.id).filter(Boolean)]), tipo, concepto, montoCentavos: centavos };
    if (tipo === "aportacion") movimiento.origenNomina = { nominaId, categoriaId: "ahorro" };
    try {
        return guardarOperacionMejora(datos => {
            if (metaId && !datos.mejoras.metas.some(m => m.id === metaId && !m.archivada)) throw new Error("Meta no disponible.");
            if (tipo === "retiro" && destinoRetiro && destinoRetiro !== "externo") {
                movimiento.reasignaciones = planRetiroAhorro(datos, metaId, centavos, destinoRetiro);
                aplicarDestinoRetiro(datos, movimiento, 1);
            }
            datos.movimientosAhorros.push(movimiento);
            if (metaId) datos.mejoras.destinosAhorro.push({ movimientoId: movimiento.id, metaId });
            fijarFechaMovimiento(datos.mejoras, "ahorro", movimiento.id, fecha);
        });
    } catch (error) { ultimoErrorAhorro = error.message; return false; }
}

function anularMovimientoAhorro(id, motivo) {
    const m = movimientosAhorros.find(m => m.id === id);
    if (!m || m.anulacion || typeof motivo !== "string" || !motivo.trim() || motivo.trim().length > 240) return false;
    if (m.reasignaciones) {
        try {
            return guardarOperacionMejora(datos => {
                const retiro = datos.movimientosAhorros.find(x => x.id === id);
                aplicarDestinoRetiro(datos, retiro, -1);
                retiro.anulacion = { motivo: motivo.trim(), fecha: new Date().toISOString() };
            });
        } catch { return false; }
    }
    return guardarCambioAhorro(movimientosAhorros.map(m => m.id === id ?
        { ...m, anulacion: { motivo: motivo.trim(), fecha: new Date().toISOString() } } : m));
}

function actualizarOrigenAhorro() {
    const selector = document.getElementById("ahorro-nomina");
    const anterior = selector.value;
    selector.replaceChildren(new Option("Selecciona una nómina", ""));
    const pagos = nominas.filter(n => n.reparto.some(c => c.id === "ahorro"));
    for (const n of [...pagos].reverse()) selector.add(new Option(n.referencia, n.id));
    selector.value = pagos.some(n => n.id === anterior) ? anterior : "";
    const retiro = campoTipoAhorro.value === "retiro";
    selector.disabled = retiro;
    selector.required = !retiro;
    const destino = document.getElementById("ahorro-destino-retiro");
    destino.disabled = !retiro;
    destino.required = retiro;
    document.getElementById("campo-destino-retiro").hidden = !retiro;
    const n = nominas.find(n => n.id === selector.value);
    let texto = retiro ? "Elige dónde quedará disponible. Se conserva el ingreso de origen; no se crea dinero nuevo." :
        "Selecciona la nómina cuya categoría Ahorro financiará esta aportación.";
    if (!retiro && n) {
        const saldo = calcularDisponibleCategoria(n, "ahorro", obtenerCompromisosNomina());
        texto = "Disponible para ahorrar: " + formatoMoneda.format(saldo.disponibleCentavos / 100);
    }
    document.getElementById("ahorro-origen-disponible").textContent = texto;
}

function detalleOrigenAhorro(movimiento, elemento) {
    const nota = document.createElement("p");
    nota.textContent = movimiento.origenNomina ? "Origen: " + describirOrigenNomina(movimiento.origenNomina) :
        movimiento.tipo === "aportacion" ? "Ahorro anterior sin nómina vinculada." : "Retiro de ahorro personal.";
    if (movimiento.reasignaciones) nota.textContent += " · Disponible en: " +
        [...new Set(movimiento.reasignaciones.map(r => NOMBRES_DESTINO_AHORRO[r.categoriaId]))].join(", ");
    elemento.appendChild(nota);
    if (movimiento.anulacion) {
        nota.textContent += " · Anulado: " + movimiento.anulacion.motivo;
    } else if (movimiento.id) {
        const boton = document.createElement("button");
        boton.type = "button"; boton.textContent = "Anular movimiento";
        boton.addEventListener("click", async () => {
                if (!await confirmarBorrado("¿Eliminar este movimiento?")) return;
                const motivo = "Eliminado por el usuario";
            const ok = anularMovimientoAhorro(movimiento.id, motivo);
            mensajeAhorro.textContent = ok ? "Movimiento anulado y saldos actualizados." :
                "No se pudo anular: revisa el motivo, los retiros posteriores y el guardado.";
            mensajeAhorro.className = ok ? "aviso ok" : "aviso error";
        });
        elemento.appendChild(boton);
    }
}

document.getElementById("ahorro-nomina").addEventListener("change", actualizarOrigenAhorro);
document.getElementById("tipo-movimiento-ahorro").addEventListener("change", actualizarOrigenAhorro);


//Retiros a gestores: mismo ingreso, nuevo destino
const NOMBRES_DESTINO_AHORRO = {basicos:"Gastos básicos",ocio:"Ocio",deudas:"Deudas",ahorro:"Ahorro disponible"};
function fuentesDisponiblesAhorro(datos) {
    const metas = new Map(datos.mejoras.destinosAhorro.map(d => [d.movimientoId,d.metaId]));
    const fuentes = [];
    for (const m of datos.movimientosAhorros) {
        if (m.anulacion) continue;
        const meta = metas.get(m.id) ?? "";
        if (m.tipo === "aportacion") { fuentes.push({movimiento:m,meta,saldo:m.montoCentavos}); continue; }
        if (m.reasignaciones) {
            for (const r of m.reasignaciones) {
                const f = fuentes.find(f => f.movimiento.id === r.aportacionId);
                if (!f || f.meta !== meta || f.saldo < r.montoCentavos) throw new Error("El retiro no corresponde al saldo de su meta.");
                f.saldo -= r.montoCentavos;
            }
        } else {
            let falta = m.montoCentavos;
            for (const f of fuentes.filter(f => f.meta === meta)) {
                const parte = Math.min(f.saldo,falta); f.saldo -= parte; falta -= parte;
            }
            if (falta) throw new Error("El retiro supera el ahorro disponible.");
        }
    }
    return fuentes;
}
function planRetiroAhorro(datos,meta,importe,destino) {
    if (!Object.hasOwn(NOMBRES_DESTINO_AHORRO,destino)) throw new Error("Selecciona un destino.");
    const partes = [];
    let falta = importe;
    for (const f of fuentesDisponiblesAhorro(datos).filter(f => f.meta === meta && f.movimiento.origenNomina)) {
        const parte = Math.min(f.saldo,falta);
        if (parte) partes.push({aportacionId:f.movimiento.id,categoriaId:destino,montoCentavos:parte});
        falta -= parte;
    }
    if (falta) throw new Error("Este importe incluye ahorro anterior sin ingreso vinculado. Reduce el monto o elige retirar fuera de la aplicación.");
    return partes;
}
function aplicarDestinoRetiro(datos,movimiento,signo) {
    const afectados = new Map();
    for (const r of movimiento.reasignaciones) {
        const a = datos.movimientosAhorros.find(a => a.id === r.aportacionId);
        const n = datos.nominas.find(n => n.id === a?.origenNomina?.nominaId);
        if (!n) throw new Error("No se encontró el ingreso de origen.");
        if (!afectados.has(n.id)) afectados.set(n.id,copiar(n));
        const origen = n.reparto.find(c => c.id === "ahorro");
        let destino = n.reparto.find(c => c.id === r.categoriaId);
        if (!destino) {
            destino = {id:r.categoriaId,nombre:NOMBRES_DESTINO_AHORRO[r.categoriaId],montoCentavos:0,porcentaje:0};
            n.reparto.push(destino);
        }
        origen.montoCentavos -= signo*r.montoCentavos;
        destino.montoCentavos += signo*r.montoCentavos;
        n.reparto = repartirNominaPorMontos(n.montoCentavos,n.reparto);
        n.modalidad = "montos";
    }
    for (const [id,antes] of afectados) datos.mejoras.cambiosIngresos.push({
        id:generarId(datos.mejoras.cambiosIngresos.map(c => c.id)),fecha:fechaLocalGasto(),
        motivo:signo===1?"Retiro de ahorro a un gestor":"Anulación de retiro de ahorro",
        antes,despues:copiar(datos.nominas.find(n => n.id === id))
    });
}
