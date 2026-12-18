package org.anii.app

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.text.DateFormat
import java.util.Date

@Composable fun SyncStatus(model: AppModel) {
    var open by remember { mutableStateOf(false) }
    var reset by remember(model.server) { mutableStateOf<ResetReview?>(null) }
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    var exportStatus by remember { mutableStateOf("") }
    val export = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/json")) { uri ->
        if (uri != null) scope.launch {
            exportStatus = try {
                withContext(Dispatchers.IO) {
                    val bytes = model.exportPending().toByteArray()
                    checkNotNull(context.contentResolver.openOutputStream(uri)).use { it.write(bytes) }
                }
                "Export saved"
            } catch (_: Exception) { "Could not export. Choose another location." }
        }
    }
    LaunchedEffect(model.server) {
        while (true) { delay(if (model.pending > 0) 10000 else 45000); if (!model.busy && !model.syncing) model.sync() }
    }
    val status = when {
        model.quarantine -> "Server changed"
        model.conflicts > 0 -> "${model.conflicts} to review"
        model.offline -> "Offline"
        model.syncing -> "Syncing…"
        model.synced == 0L -> "Online only"
        else -> "Synced"
    }
    TextButton(onClick = { model.loadReview(); open = true }) {
        Text(status + if (model.conflicts == 0 && model.pending > 0) " · ${model.pending} pending" else "", style = MaterialTheme.typography.labelMedium)
    }
    if (open) AlertDialog(onDismissRequest = { open = false },title = { Text("Sync status") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()),verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(if (model.synced == 0L) "Connect to download your plan." else "Last synced " + DateFormat.getDateTimeInstance().format(Date(model.synced)))
                Text("AI and server settings require a connection.")
                if (model.quarantine) {
                    Text("The database changed. Pending edits won’t be sent. Export a copy before resetting.")
                    TextButton(onClick = { reset = model.resetReview }, enabled = model.resetReview != null) { Text("Reset local plan") }
                }
                val hasDrafts = model.drafts.export(model.server).length() > 0
                if (model.pending > 0 || hasDrafts) TextButton(onClick = { export.launch("anii-unsynced.json") }) {
                    Text(if (hasDrafts) "Export pending changes and Capture drafts" else "Export pending changes")
                }
                if (exportStatus.isNotEmpty()) Text(exportStatus)
                if (model.error.isNotEmpty()) Text(model.error,color = MaterialTheme.colorScheme.error)
                model.review.forEach { item ->
                    val id = item.text("id")
                    HorizontalDivider()
                    Text(item.text("title"),style = MaterialTheme.typography.titleMedium)
                    Text(item.text("person")+" · "+item.text("problem", if (item.optBoolean("waiting")) "Waiting for an earlier change" else "Saved on this device"))
                    if (item.has("problem") && !model.quarantine) {
                        for ((label,field) in listOf("Original" to "base","On this device" to "local","On server" to "server")) {
                            Text(label,style = MaterialTheme.typography.labelLarge)
                            Text(item.text(field),style = MaterialTheme.typography.bodySmall)
                        }
                        var edited by remember(id, item.has("editable"), if(item.optBoolean("canCopy") || item.has("collision")) item.text("version") else null) { mutableStateOf(item.text("editable")) }
                        if (item.has("editable")) OutlinedTextField(edited,{edited=it},label={Text("Edit result")})
                        val profileChoice = item.optJSONObject("profileChoice")
                        if (profileChoice != null) {
                            val options = profileChoice.rows("options")
                            val label = if (item.optBoolean("canCopy")) "Save as new under…" else profileChoice.text("label")
                            key(id, item.text("version")) {
                                ChoiceMenu(label, options.map { it.text("key") to it.text("name") }) { selected ->
                                    model.resolve(id,profileChoice.text("role"),selected,item.text("version"))
                                }
                            }
                            TextButton(onClick = { model.resolve(id,"server",null,item.text("version")) }) { Text("Discard change") }
                        } else if (item.has("collision")) {
                            val collision = item.getJSONObject("collision")
                            if (collision.has("reuse")) Button(onClick = { model.resolve(id,"reuse",collision.text("reuse"),item.text("version")) }) {
                                Text("Use existing “${collision.text("name")}”")
                            }
                            Button(onClick = { model.resolve(id,"mine",edited,item.text("version")) }) { Text("Create with edited name") }
                            TextButton(onClick = { model.resolve(id,"server",null,item.text("version")) }) {
                                Text(if (collision.optInt("count") > 0) "Discard local project and labels, keep tasks" else "Discard local project")
                            }
                        } else if (item.has("projectOptions")) {
                            Button(onClick = { model.resolve(id,"rehome","",item.text("version")) }) { Text("Save without project") }
                            val projects = item.rows("projectOptions")
                            if (projects.isNotEmpty()) key(id, item.text("version")) {
                                ChoiceMenu("Save in project", projects.map { it.text("key") to it.text("name") }) { selected ->
                                    model.resolve(id,"rehome",selected,item.text("version"))
                                }
                            }
                        } else {
                            val copy = item.optBoolean("canCopy")
                            if (item.optBoolean("canRetry")) Button(onClick = { model.resolve(id,if(copy) "copy" else "mine",edited.takeIf { item.has("editable") },item.text("version")) }) {
                                Text(if(copy) "Save as new" else if(item.text("verb") == "deleteTask") "Delete task" else if(item.text("verb") == "deleteProject") "Delete project" else "Keep mine")
                            }
                            TextButton(onClick = { model.resolve(id,"server",null,item.text("version")) }) { Text("Use server") }
                        }
                    }
                }
            }
        },confirmButton = { TextButton(onClick = { open=false }) { Text("Close") } },
        dismissButton = { TextButton(onClick = { model.sync() },enabled = !model.syncing && !model.quarantine) { Text("Sync now") } })
    reset?.let { expected -> AlertDialog(onDismissRequest={reset=null},title={Text("Discard pending edits?")},
        text={Text("All pending edits on this device for this server will be lost.")},
        confirmButton={TextButton(onClick={reset=null;open=false;model.resetLocal(expected)}){Text("Discard and reset")}},
        dismissButton={TextButton(onClick={reset=null}){Text("Cancel")}}) }
}
