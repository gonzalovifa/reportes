import firebase from 'firebase/compat/app';
import 'firebase/compat/firestore';
import 'firebase/compat/storage';
import type {
  ConfiguracionEvaluacion,
  ResultadoEstudiante,
  HistoricalResult,
  ProcessedEvaluation,
  Colegio,
  Docente
} from '../types';

// =================================================================
// CONFIGURACIÓN DE FIREBASE
// =================================================================
const firebaseConfig = {
  apiKey: "AIzaSyAvZfDwweh1b8jh1rYkUPA5-1vc8YIdwz0",
  authDomain: "sistema-evaluacion-bc9e9.firebaseapp.com",
  projectId: "sistema-evaluacion-bc9e9",
  storageBucket: "sistema-evaluacion-bc9e9.firebasestorage.app",
  messagingSenderId: "650316326823",
  appId: "1:650316326823:web:830fca8f641b7c9a1bf882",
  measurementId: "G-ERCX7VSD0K",
};

export const firebaseNotConfigured =
  !firebaseConfig.projectId || firebaseConfig.projectId === "TU_PROJECT_ID_AQUI";

let db: firebase.firestore.Firestore | null = null;
let storage: firebase.storage.Storage | null = null;
export let hasCloudBackend = false;

if (!firebaseNotConfigured) {
  try {
    if (!firebase.apps.length) {
      firebase.initializeApp(firebaseConfig);
    }
    db = firebase.firestore();
    storage = firebase.storage();

    // Test de conectividad (escritura mínima)
    if (db) {
      db.collection('_connectivity_test').doc('test').set({
        timestamp: new Date().toISOString(),
        test: 'connection_check'
      }).then(() => {
        console.log('[GradeRight] ✅ Test de conectividad exitoso - Firebase funciona correctamente');
        hasCloudBackend = true;
      }).catch((error) => {
        console.error('[GradeRight] ❌ Error en test de conectividad:', error);
        hasCloudBackend = false;
      });
    }

    console.log('[GradeRight] Firebase configurado correctamente.');
  } catch (error) {
    console.error('[GradeRight] Error inicializando Firebase:', error);
    hasCloudBackend = false;
  }
} else {
  console.warn('[GradeRight] Firebase no está configurado; se usará solo almacenamiento local.');
}

const CONFIG_COLLECTION = 'configurations';
const CONFIG_DOC_ID = 'main-v1';
const STUDENT_RESULTS_COLLECTION = 'studentResults';
const PROCESSED_EVALUATIONS_COLLECTION = 'processedEvaluations';
export const LOCAL_STORAGE_BACKUP_KEY = 'gradeRightConfigs_backup';
export const LOCAL_PROCESSED_EVALUATIONS_KEY = 'gradeRightProcessedEvaluations_backup';
const LOCAL_STORAGE_EVALUATION_LIMIT = 10;

// =================================================================
// UTILIDADES STORAGE / ARCHIVOS
// =================================================================

// Convierte dataURL (base64) a Blob (por si alguna vez lo necesitas)
function dataURLToBlob(dataUrl: string): Blob {
  const [meta, b64] = dataUrl.split(',');
  const mime = /data:(.*?);base64/.exec(meta)?.[1] ?? 'application/octet-stream';
  const bin = atob(b64);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

export const uploadFileToStorage = async (
  fileContent: string,
  fileName: string,
  configId: string
): Promise<string | null> => {
  if (!storage || !hasCloudBackend) {
    console.log('[GradeRight] Firebase Storage not available');
    return null;
  }

  try {
    const safeId = (configId && String(configId).trim()) || `config-${Date.now()}`;
    const safeName = (fileName && fileName.trim()) || 'archivo.pdf';
    const path = `evaluations/${safeId}/${safeName}`;
    const storageRef = storage.ref(path);

    // Subir contenido base64 directamente
    const uploadTask = await storageRef.putString(fileContent, 'data_url');
    const downloadURL = await uploadTask.ref.getDownloadURL();

    console.log(`[GradeRight] ✅ File uploaded to Storage: ${safeName} -> ${downloadURL}`);
    return downloadURL;
  } catch (error) {
    console.error('[GradeRight] ❌ Error uploading file to Storage:', error);
    return null;
  }
};

export const getFileFromStorage = async (downloadURL: string): Promise<string | null> => {
  if (!hasCloudBackend) return null;

  try {
    const response = await fetch(downloadURL);
    const blob = await response.blob();

    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.readAsDataURL(blob);
    });
  } catch (error) {
    console.error('[GradeRight] Error downloading file from Storage:', error);
    return null;
  }
};

// =================================================================
// SANITIZACIÓN
// =================================================================

function sanitizeData(data: any): any | null {
  try {
    let cleanData = JSON.parse(JSON.stringify(data));
    cleanData = deepSanitize(cleanData);
    return cleanData;
  } catch (error) {
    console.error("CRITICAL: Failed to sanitize data due to circular structure.", error);
    return null;
  }
}

function deepSanitize(obj: any): any {
  if (obj === null || obj === undefined) return null;
  if (typeof obj !== 'object') return obj;
  if (obj instanceof Date) return obj.toISOString();

  if (Array.isArray(obj)) {
    return obj.map(item => {
      if (item === null || item === undefined) return null;
      if (typeof item !== 'object') return item;
      if (item instanceof Date) return item.toISOString();

      const cleaned: any = {};
      for (const [key, value] of Object.entries(item)) {
        if (isSerializableValue(value) && !isFileContentField(key)) {
          cleaned[key] = deepSanitize(value);
        } else if (isFileContentField(key)) {
          console.warn(`[GradeRight] Skipping file content field in array item: ${key}`);
        }
      }
      return cleaned;
    }).filter(item => item !== null && item !== undefined);
  }

  const sanitized: any = {};
  for (const [key, value] of Object.entries(obj)) {
    if (isFileContentField(key)) {
      // No queremos enviar base64 enormes a Firestore
      continue;
    }
    if (isSerializableValue(value)) {
      sanitized[key] = deepSanitize(value);
    } else {
      console.warn(`[GradeRight] Skipping non-serializable property: ${key}`, typeof value);
    }
  }
  return sanitized;
}

function isFileContentField(key: string): boolean {
  // agrega aquí nombres alternativos si tu UI usa otros
  const fileFields = ['testFileContent', 'specFileContent', 'fileContent'];
  return fileFields.includes(key);
}

function isSerializableValue(value: any): boolean {
  if (value === null || value === undefined) return true;
  const type = typeof value;
  if (type === 'string' || type === 'number' || type === 'boolean') return true;
  if (value instanceof Date) return true;
  if (type === 'object' && (Array.isArray(value) || value.constructor === Object)) return true;
  return false;
}

// =================================================================
// CARGAR CONFIGURACIONES
// =================================================================

export const loadConfigurationsFromFirestore = async (): Promise<ConfiguracionEvaluacion[] | null> => {
  if (!hasCloudBackend || !db) {
    console.log('[GradeRight] No cloud backend available, returning null');
    return null;
  }

  const docRef = db.collection(CONFIG_COLLECTION).doc(CONFIG_DOC_ID);

  try {
    console.log('[GradeRight] Intentando cargar configuraciones desde Firebase...');
    const docSnap = await docRef.get();

    if (docSnap.exists) {
      const rawData = docSnap.data();
      if (rawData && rawData.configs) {
        const sanitized = sanitizeData(rawData.configs);
        if (Array.isArray(sanitized)) {
          // Adjuntar archivos desde Storage si hay URLs
          const configsWithFiles = await Promise.all(
            sanitized.map(async (config: any) => {
              if (config.testFileURL && !config.testFileContent) {
                try {
                  console.log(`[GradeRight] 📥 Downloading TEST file for config ${config.id}...`);
                  const content = await getFileFromStorage(config.testFileURL);
                  if (content) config.testFileContent = content;
                } catch (e) {
                  console.warn('[GradeRight] No se pudo descargar TEST file:', e);
                }
              }
              if (config.specFileURL && !config.specFileContent) {
                try {
                  console.log(`[GradeRight] 📥 Downloading SPEC file for config ${config.id}...`);
                  const content = await getFileFromStorage(config.specFileURL);
                  if (content) config.specFileContent = content;
                } catch (e) {
                  console.warn('[GradeRight] No se pudo descargar SPEC file:', e);
                }
              }
              // Normaliza fecha (si llega con ISO)
              if (config && typeof config.fecha === 'string' && config.fecha.includes('T')) {
                config.fecha = config.fecha.split('T')[0];
              }
              return config;
            })
          );
          console.log(`[GradeRight] ✅ ${configsWithFiles.length} configuraciones cargadas exitosamente`);
          return configsWithFiles;
        }
        return null;
      }
    }

    console.log('[GradeRight] Documento de Firestore está vacío.');
    return [];
  } catch (error) {
    console.error('[GradeRight] ❌ Error cargando desde Firestore:', error);
    hasCloudBackend = false;
    return null;
  }
};

// =================================================================
// GUARDAR CONFIGURACIONES CON DIAGNÓSTICO DETALLADO
// =================================================================

export const saveConfigurationsToFirestore = async (
  configs: ConfiguracionEvaluacion[]
): Promise<void> => {
  if (!hasCloudBackend || !db) {
    console.log('[GradeRight] Firebase not available, performing local-only save.');
    return;
  }
  
  try {
    console.log('[GradeRight] 🔄 === INICIO DIAGNÓSTICO ===');
    console.log(`[GradeRight] 📊 Recibidas ${configs.length} configuraciones`);
    
    // DIAGNÓSTICO DETALLADO
    configs.forEach((config, index) => {
      console.log(`\n[GradeRight] 🔍 CONFIG ${index + 1}:`);
      console.log(`  - ID: ${config.id}`);
      console.log(`  - Nombre: ${config.nombre}`);
      
      // ANÁLISIS TEST FILE
      if (config.testFileContent) {
        const testSize = config.testFileContent.length;
        const testIsBase64 = config.testFileContent.startsWith('data:');
        console.log(`  ✅ TEST FILE encontrado:`);
        console.log(`    - Tamaño: ${testSize} caracteres`);
        console.log(`    - Es base64: ${testIsBase64}`);
        console.log(`    - Nombre: ${config.testFileName || 'SIN NOMBRE'}`);
      } else {
        console.log(`  ❌ TEST FILE: No presente`);
      }
      
      // ANÁLISIS SPEC FILE  
      if (config.specFileContent) {
        const specSize = config.specFileContent.length;
        const specIsBase64 = config.specFileContent.startsWith('data:');
        console.log(`  ✅ SPEC FILE encontrado:`);
        console.log(`    - Tamaño: ${specSize} caracteres`);
        console.log(`    - Es base64: ${specIsBase64}`);
        console.log(`    - Nombre: ${config.specFileName || 'SIN NOMBRE'}`);
      } else {
        console.log(`  ❌ SPEC FILE: No presente`);
      }
    });

    console.log('\n[GradeRight] 🚀 Iniciando procesamiento...');

    const configsForFirestore = await Promise.all(
      configs.map(async (originalConfig, index) => {
        console.log(`\n[GradeRight] 📦 Procesando CONFIG ${index + 1} (${originalConfig.id})`);
        
        const cfgId = originalConfig.id || `config-${Date.now()}`;
        console.log(`[GradeRight]   📋 ID final: ${cfgId}`);

        let testFileURL = originalConfig.testFileURL;
        let specFileURL = originalConfig.specFileURL;

        // ===== TEST (PRUEBA) =====
        if (typeof originalConfig.testFileContent === 'string' && originalConfig.testFileContent.startsWith('data:')) {
            const testName = originalConfig.testFileName || 'prueba.pdf';
            try {
                const url = await uploadFileToStorage(originalConfig.testFileContent, testName, cfgId);
                if (url) {
                    testFileURL = url;
                    console.log(`[GradeRight]   ✅ TEST file subido exitosamente.`);
                } else {
                    console.log(`[GradeRight]   ❌ TEST file: uploadFileToStorage retornó null`);
                }
            } catch (e) {
                console.error(`[GradeRight]   💥 ERROR subiendo TEST file:`, e);
            }
        } else {
          console.log(`[GradeRight]   ⏭️ TEST file: Saltando (no es base64 válido)`);
        }

        // ===== SPEC (TABLA) =====
        if (typeof originalConfig.specFileContent === 'string' && originalConfig.specFileContent.startsWith('data:')) {
            const specName = originalConfig.specFileName || 'especificaciones.pdf';
            try {
                const url = await uploadFileToStorage(originalConfig.specFileContent, specName, cfgId);
                if (url) {
                    specFileURL = url;
                    console.log(`[GradeRight]   ✅ SPEC file subido exitosamente.`);
                } else {
                    console.log(`[GradeRight]   ❌ SPEC file: uploadFileToStorage retornó null`);
                }
            } catch (e) {
                console.error(`[GradeRight]   💥 ERROR subiendo SPEC file:`, e);
            }
        } else {
          console.log(`[GradeRight]   ⏭️ SPEC file: Saltando (no es base64 válido)`);
        }

        // 🚀 CORRECCIÓN: Crear un nuevo objeto para Firestore omitiendo los campos de contenido base64,
        // en lugar de usar `delete`. Esto previene cualquier mutación del estado original.
        const { testFileContent, specFileContent, ...restOfConfig } = originalConfig;
        
        console.log(`[GradeRight]   ✅ CONFIG ${index + 1} procesado completamente`);
        return {
            ...restOfConfig,
            testFileURL,
            specFileURL,
        };
      })
    );

    console.log('\n[GradeRight] 💾 Guardando en Firestore...');
    const sanitizedConfigs = sanitizeData(configsForFirestore);
    if (sanitizedConfigs === null) {
      const error = new Error(
        'Save aborted: Data contains circular references or is otherwise not serializable.'
      );
      console.error(`[GradeRight] ${error.message}`);
      throw error;
    }

    const docRef = db.collection(CONFIG_COLLECTION).doc(CONFIG_DOC_ID);
    await docRef.set({ configs: sanitizedConfigs });

    console.log('[GradeRight] ✅ Configurations saved to Firebase.');
    console.log('[GradeRight] 🔄 === FIN DIAGNÓSTICO ===\n');

    // Verificación
    const verification = await docRef.get();
    if (verification.exists) {
      console.log('[GradeRight] ✅ Verification successful: data saved correctly');
    }
  } catch (error) {
    console.error('[GradeRight] ❌ Error saving to Firebase:', error);
    hasCloudBackend = false;
    throw error;
  }
};

// =================================================================
// PROCESSED EVALUATIONS / HISTÓRICO / ETC. (sin cambios de lógica)
// =================================================================

export const saveProcessedEvaluation = async (
  evaluation: Omit<ProcessedEvaluation, 'id'>,
  context: { colegio: Colegio; docente: Docente }
): Promise<ProcessedEvaluation> => {
  const evaluationWithContext: ProcessedEvaluation = {
    ...evaluation,
    id: `${evaluation.configuracion.id}_${context.colegio.id}_${context.docente.id}_${new Date().getTime()}`,
    colegioId: context.colegio.id,
    docenteId: context.docente.id,
  };

  if (!hasCloudBackend || !db) {
    console.log('[GradeRight] Firebase not available, saving processed evaluation locally.');
    const sanitizedEvaluation = sanitizeData(evaluationWithContext);
    if (!sanitizedEvaluation) {
      console.error('Save to local storage aborted: Evaluation data is not serializable.');
      return evaluationWithContext;
    }

    let evaluations: ProcessedEvaluation[] = [];
    try {
      const existingData = window.localStorage.getItem(LOCAL_PROCESSED_EVALUATIONS_KEY);
      if (existingData) {
        const parsed = JSON.parse(existingData);
        if (Array.isArray(parsed)) {
          evaluations = parsed;
        } else {
          console.warn('Local processed evaluations were not an array. Resetting.');
        }
      }
    } catch (error) {
      console.error('[GradeRight] Error parsing local processed evaluations. Resetting storage.', error);
      evaluations = [];
    }

    let updatedEvaluations = [sanitizedEvaluation, ...evaluations.filter(e => e.id !== sanitizedEvaluation.id)];
    updatedEvaluations.sort((a, b) => new Date(b.processedAt).getTime() - new Date(a.processedAt).getTime());

    if (updatedEvaluations.length > LOCAL_STORAGE_EVALUATION_LIMIT) {
      console.warn(
        `[GradeRight] Local storage limit reached. Keeping only the ${LOCAL_STORAGE_EVALUATION_LIMIT} most recent evaluations.`
      );
      updatedEvaluations = updatedEvaluations.slice(0, LOCAL_STORAGE_EVALUATION_LIMIT);
    }

    try {
      window.localStorage.setItem(LOCAL_PROCESSED_EVALUATIONS_KEY, JSON.stringify(updatedEvaluations));
      console.log(
        `[GradeRight] ✅ Processed evaluation report saved to Local Storage. Total reports stored: ${updatedEvaluations.length}.`
      );
    } catch (error) {
      console.error(
        'Failed to save to local storage. It might be full, or the single report is too large.',
        error
      );
      alert(
        'Error: No se pudo guardar el reporte en el almacenamiento local. Es posible que el almacenamiento esté lleno o el reporte individual sea demasiado grande.'
      );
    }

    return evaluationWithContext;
  }

  const sanitizedEvaluation = sanitizeData(evaluationWithContext);
  if (sanitizedEvaluation === null) {
    const error = new Error('Save aborted: Processed evaluation data is not serializable.');
    console.error(`[GradeRight] ${error.message}`);
    throw error;
  }

  try {
    await db.collection(PROCESSED_EVALUATIONS_COLLECTION).doc(sanitizedEvaluation.id).set(sanitizedEvaluation);
    console.log(
      `[GradeRight] ✅ Processed evaluation report saved to Firebase with ID: ${sanitizedEvaluation.id}`
    );
    return evaluationWithContext;
  } catch (error) {
    console.error('[GradeRight] Error saving processed evaluation to Firebase:', error);
    throw error;
  }
};

export const loadAllProcessedEvaluations = async (): Promise<ProcessedEvaluation[]> => {
  if (!hasCloudBackend || !db) {
    console.log('[GradeRight] Firebase not available, loading processed evaluations locally.');
    try {
      const localData = window.localStorage.getItem(LOCAL_PROCESSED_EVALUATIONS_KEY);
      const evaluations = localData ? JSON.parse(localData) : [];
      if (Array.isArray(evaluations)) {
        console.log(`[GradeRight] Loaded ${evaluations.length} processed reports from Local Storage.`);
        return evaluations;
      }
      return [];
    } catch (error) {
      console.error('[GradeRight] Error loading processed evaluations from Local Storage:', error);
      return [];
    }
  }

  try {
    const querySnapshot = await db.collection(PROCESSED_EVALUATIONS_COLLECTION).get();
    const evaluations: ProcessedEvaluation[] = [];
    querySnapshot.forEach((docSnap) => {
      const rawData = docSnap.data();
      const sanitized = sanitizeData(rawData);
      if (sanitized) evaluations.push(sanitized as ProcessedEvaluation);
    });

    evaluations.sort((a, b) => new Date(b.processedAt).getTime() - new Date(a.processedAt).getTime());
    console.log(`[GradeRight] Loaded ${evaluations.length} processed evaluation reports.`);
    return evaluations;
  } catch (error) {
    console.error('[GradeRight] Error loading all processed evaluations:', error);
    return [];
  }
};

export const deleteProcessedEvaluation = async (id: string): Promise<void> => {
  if (!hasCloudBackend || !db) {
    console.log('[GradeRight] Firebase not available, deleting processed evaluation locally.');
    try {
      const existingData = window.localStorage.getItem(LOCAL_PROCESSED_EVALUATIONS_KEY);
      if (existingData) {
        const evaluations: ProcessedEvaluation[] = JSON.parse(existingData);
        if (Array.isArray(evaluations)) {
          const updatedEvaluations = evaluations.filter(e => e.id !== id);
          window.localStorage.setItem(LOCAL_PROCESSED_EVALUATIONS_KEY, JSON.stringify(updatedEvaluations));
          console.log(`[GradeRight] ✅ Processed evaluation report with ID ${id} deleted from Local Storage.`);
        }
      }
    } catch (error) {
      console.error('[GradeRight] Error deleting processed evaluation from Local Storage:', error);
    }
    return;
  }

  try {
    await db.collection(PROCESSED_EVALUATIONS_COLLECTION).doc(id).delete();
    console.log(`[GradeRight] ✅ Processed evaluation report with ID: ${id} deleted from Firebase.`);
  } catch (error) {
    console.error('[GradeRight] Error deleting processed evaluation from Firebase:', error);
    throw error;
  }
};

export const getStudentHistory = async (studentId: string): Promise<HistoricalResult[]> => {
  if (!hasCloudBackend || !db) return [];

  const docRef = db.collection(STUDENT_RESULTS_COLLECTION).doc(studentId);
  try {
    const docSnap = await docRef.get();
    if (docSnap.exists) {
      const data = docSnap.data();
      const sanitized = sanitizeData(data?.history);
      return Array.isArray(sanitized) ? sanitized : [];
    }
    return [];
  } catch (error) {
    console.error(`Error getting student history for ${studentId}:`, error);
    return [];
  }
};

export const saveStudentResults = async (
  results: ResultadoEstudiante[],
  config: ConfiguracionEvaluacion
): Promise<void> => {
  if (!hasCloudBackend || !db) return;

  const batch = db.batch();

  for (const student of results) {
    if (!student.idEstudiante) continue;

    const docRef = db.collection(STUDENT_RESULTS_COLLECTION).doc(student.idEstudiante);

    const newResult: HistoricalResult = {
      evaluationId: config.id,
      evaluationName: config.nombre,
      date: config.fecha,
      percentage: config.numeroPreguntas > 0 ? (student.correctas / config.numeroPreguntas) * 100 : 0,
      puntajeObtenido: student.puntajeObtenido,
      puntajeTotal: student.puntajeTotal,
    };

    try {
      const docSnap = await docRef.get();
      let history: HistoricalResult[] = [];

      if (docSnap.exists) {
        const existingData = docSnap.data();
        const sanitized = sanitizeData(existingData?.history);
        if (Array.isArray(sanitized)) {
          history = sanitized;
        }
      }

      const filteredHistory = history.filter(h => h.evaluationId !== config.id);
      filteredHistory.push(newResult);
      filteredHistory.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

      batch.set(docRef, { history: filteredHistory }, { merge: true });
    } catch (error) {
      console.warn(
        `[GradeRight] No se pudo obtener el historial para el estudiante ${student.idEstudiante} (probablemente sin conexión). El nuevo resultado se guardará sin fusionar el historial.`
      );
      const historyWithOnlyNewResult = [newResult];
      batch.set(docRef, { history: historyWithOnlyNewResult }, { merge: true });
    }
  }

  try {
    await batch.commit();
    console.log(`[GradeRight] ✅ Lote de resultados de ${results.length} estudiantes escrito/encolado.`);
  } catch (error) {
    console.error('Error al confirmar el lote de resultados de estudiantes:', error);
    throw error;
  }
};