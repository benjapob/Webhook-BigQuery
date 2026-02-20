/**
 * WEBHOOK → BIGQUERY
 * Compatible con JSON de Alta Video o cualquier proveedor ANPR
 */

const ENV = PropertiesService.getScriptProperties().getProperty("ENV") || "prod";

// ---- Valores DB ----
const PROJECT_ID = '';
const DATASET_ID = '';
const TABLE_CAR_EVENT   = '';
const TABLE_CAR_STATUS   = '';

//POST, para crear registros de eventos
function doPost(e) {
  
    if (ENV === 'dev') {
      try {
        // ---- Parseo del JSON recibido ----
        const body = JSON.parse(e?.postData.contents);
        logPersistente(body);
        

        // ---- Preparar datos ----
        const eventId   = Utilities.getUuid();
        const now       = new Date();

        // Si la API no trae timestamp, usamos el de recepción
        const ts = body.timestamp ? new Date(body.timestamp) : now;

        if (!body?.camera_id) {
          return ContentService
            .createTextOutput(JSON.stringify({ status: "error", message: 'Faltan campos: camera_id' }))
            .setMimeType(ContentService.MimeType.JSON);
        }

        if (body?.license_plate.length < 6) {
          return ContentService
            .createTextOutput(JSON.stringify({ status: "error", message: 'License_plate debe tener mínimo 6 dígitos.' }))
            .setMimeType(ContentService.MimeType.JSON);
        }

        // ---- Verificación de Patente ----
        const existePatente = existeLicensePlate(body.license_plate);

        if (!existePatente) {
          return ContentService
            .createTextOutput(JSON.stringify({ status: "error", message: 'License_plate no existe en BDD.' }))
            .setMimeType(ContentService.MimeType.JSON);
        }

        if (body?.img) {
          // Folder donde guardar
          const folderId = "testAVIS"; 
          const folder = DriveApp.getFolderById(folderId);

          // Obtener Base64
          let base64Data = body.img;

          // Si viene con "data:image/xxx;base64," lo removemos
          const match = base64Data.match(/^data:(.*?);base64,(.*)$/);
          let mimeType = "image/jpeg";
          let rawBase64 = base64Data;

          if (match) {
            mimeType = match[1];      // ejemplo: "image/png"
            rawBase64 = match[2];     // el puro base64
          }

          // Convertir a blob
          const bytes = Utilities.base64Decode(rawBase64);
          const blob = Utilities.newBlob(bytes, mimeType, "imagen_" + Date.now());

          // Guardar en Drive
          const file = folder.createFile(blob);
          //file.getId()
          //file.getUrl()
        }

        const row = {
          event_id: eventId,
          timestamp: ts.toISOString(),
          date: Utilities.formatDate(ts, 'GMT', 'yyyy-MM-dd'),
          camera_id: body.camera_id,
          camera_name: body.camera_name || null,
          mode: body.mode || null,
          license_plate: body.license_plate || null,
          created_at: now.toISOString()
        };

        // ---- Insertar en BigQuery ----
        const response = BigQuery.Tabledata.insertAll(
          {
            rows: [
              { json: row }
            ]
          },
          PROJECT_ID,
          DATASET_ID,
          TABLE_CAR_EVENT
        );

        if (response.insertErrors) {
          throw JSON.stringify(response.insertErrors);
        }

        // ---- Actualizar en BigQuery ----
        const car_status = {
          last_updated: ts.toISOString(),
          date: Utilities.formatDate(ts, 'GMT', 'yyyy-MM-dd'),
          parking_lot: body.camera_name || null,
          status: body.mode == 'ENTRADA' ? 'IN' : 'OUT',
          license_plate: body.license_plate || null
        };

        const update_response = updateCarStatusSQL(car_status);

        if (update_response != true) {
          throw JSON.stringify(update_response);
        }

        // ---- Respuesta al servidor origen ----
        return ContentService
          .createTextOutput(JSON.stringify({ status: "ok", id: eventId }))
          .setMimeType(ContentService.MimeType.JSON);

      } catch (err) {
        return ContentService
          .createTextOutput(JSON.stringify({ status: "error", message: err }))
          .setMimeType(ContentService.MimeType.JSON);
      }
    } else {
      // código real para producción
    }
}

//GET, obtener registros de eventos filtrados por queryparams limit, offset, license_plate, date
function doGet(e) {
  if (ENV === 'dev') {
    // Parámetros recibidos por GET
    const limit  = parseInt(e?.parameter.limit  || "50", 10);   // Ej: ?limit=50
    const offset = parseInt(e?.parameter.offset || "0", 10);    // Ej: ?offset=100
    const license_plate = e?.parameter.license_plate || "";   //Ej: ?license_plate=ABCD12
    const date = e?.parameter.date || "";   // Ej: ?date=25-11-2025
    // --- Construcción dinámica del WHERE ---
    let filters = [];

    if (license_plate !== "") {
      filters.push(`license_plate = @license_plate`);
    }

    if (date !== "") {
      //date = normalizarFecha(date); // ahora queda YYYY-MM-DD
      filters.push(`timestamp <= TIMESTAMP(@date)`);
    }

    // Si no hay filtros, dejar WHERE TRUE
    const whereClause = filters.length > 0
      ? "WHERE " + filters.join(" AND ")
      : "WHERE TRUE";

    // --- Query dinámico ---
    const query = `
      WITH ultimos_eventos AS (
        SELECT
          license_plate,
          ARRAY_AGG(ev ORDER BY timestamp DESC LIMIT 1)[OFFSET(0)] AS ultimoEvento
        FROM \`looker-test-2.rentaCarDB.camera_count\` ev
        ${whereClause}
        GROUP BY license_plate
      )
      SELECT
        license_plate,
        ultimoEvento.mode AS status_at_date,
        ultimoEvento.timestamp AS last_updated
      FROM ultimos_eventos
      LIMIT @limit OFFSET @offset
    `;

    // --- Parámetros SQL ---
    const params = [
      {name: "limit",  parameterType:{type:"INT64"}, parameterValue:{value: limit}},
      {name: "offset", parameterType:{type:"INT64"}, parameterValue:{value: offset}},
    ];

    if (license_plate !== "") {
      params.push({
        name: "license_plate",
        parameterType: {type: "STRING"},
        parameterValue: {value: license_plate}
      });
    }

    if (date !== "") {
      params.push({
        name: "date",
        parameterType: {type: "STRING"},
        parameterValue: {value: date}
      });
    }

    const request = {
      query: query,
      useLegacySql: false,
      parameterMode: "NAMED",
      queryParameters: params
    };

    const queryResults = BigQuery.Jobs.query(request, PROJECT_ID);

    // Esperar a que el Job termine
    const jobId = queryResults.jobReference.jobId;

    let rows = [];
    if (queryResults.rows) {
      rows = parseBigQueryRows(queryResults.rows, queryResults.schema.fields);
    }

    const output = {
      status: "ok",
      limit: limit,
      offset: offset,
      rowCount: rows.length,
      rows: rows
    };

    Logger.log(JSON.stringify(output))

    return ContentService
      .createTextOutput(JSON.stringify(output))
      .setMimeType(ContentService.MimeType.JSON);

  } else {
      // código real para producción
  }
}

/* HELPERS */
function parseBigQueryRows(rows, fields) {
  return rows.map(row => {
    const obj = {};

    row.f.forEach((cell, idx) => {
      const field = fields[idx];
      let value = cell.v;

      if (value === null) {
        obj[field.name] = null;
        return;
      }

      if (field.name === 'status_at_date') {
        value = value === 'ENTRADA' ? 'IN' : 'OUT';
      }

      // Convertir TIMESTAMP numérico → ISO
      if (field.type === "TIMESTAMP") {
        obj[field.name] = new Date(parseFloat(value) * 1000).toISOString();
      } else {
        obj[field.name] = value;
      }
    });

    return obj;
  });
}

function updateCarStatusSQL(car_status) {

  const query = `
    UPDATE \`${PROJECT_ID}.${DATASET_ID}.${TABLE_CAR_STATUS}\`
    SET
      status = @status,
      last_updated = @last_updated,
      parking_lot = @parking_lot,
      date = @date
    WHERE license_plate = @license_plate
  `;

  const request = {
    query: query,
    useLegacySql: false,
    parameterMode: "NAMED",
    queryParameters: [
      {name: "status",        parameterType: {type: "STRING"},    parameterValue: {value: car_status.status}},
      {name: "last_updated",  parameterType: {type: "TIMESTAMP"}, parameterValue: {value: car_status.last_updated}},
      {name: "parking_lot",   parameterType: {type: "STRING"},    parameterValue: {value: car_status.parking_lot}},
      {name: "date",          parameterType: {type: "DATE"},      parameterValue: {value: car_status.date}},
      {name: "license_plate", parameterType: {type: "STRING"},    parameterValue: {value: car_status.license_plate}}
    ]
  };

  try {
    const response = BigQuery.Jobs.query(request, PROJECT_ID);

    // BigQuery retorna errores aquí
    if (response?.status?.errorResult) {
      return response.status.errors;
    }

    return true; // OK
  } catch (e) {
    return e;
  }
}

function existeLicensePlate(plate) {

  const query = `
    SELECT 1
    FROM \`${PROJECT_ID}.${DATASET_ID}.${TABLE_CAR_STATUS}\`
    WHERE license_plate = @plate
    LIMIT 1
  `;

  const request = {
    query: query,
    useLegacySql: false,
    parameterMode: "NAMED",
    queryParameters: [
      {
        name: "plate",
        parameterType: { type: "STRING" },
        parameterValue: { value: plate }
      }
    ]
  };

  try {
    const response = BigQuery.Jobs.query(request, projectId);

    if (response?.status?.errorResult) {
      // Logger.log("BigQuery error: " + JSON.stringify(response.status.errors));
      return null;
    }

    // Si hay filas → existe
    return (response.rows && response.rows.length > 0);

  } catch (err) {
    // Logger.log("Exception: " + err);
    return null;
  }
}

function normalizarFecha(fecha) {
  if (!fecha) return "";
  
  const [dd, mm, yyyy] = fecha.split("-");
  return `${yyyy}-${mm}-${dd}`;
}

function logPersistente(msg) {
  const ss = SpreadsheetApp.openById("looker test");
  const sh = ss.getSheetByName("Logs");

  sh.appendRow([new Date(), msg]);
}
