@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)
package org.anii.app

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.Send
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import org.json.JSONObject
import kotlinx.coroutines.launch

private val roots = listOf("now", "backlog", "projects", "calendar", "completed", "chores")
private val titles = mapOf("now" to "Now", "backlog" to "Backlog", "projects" to "Projects", "project" to "Project", "calendar" to "Calendar", "completed" to "Completed", "settings" to "Settings", "chat" to "Capture", "chores" to "Chores")

@Composable fun AniiApp(model: AppModel) {
    if (model.server.isEmpty()) { ConnectionScreen(model, false) {}; return }
    var connectionEditor by rememberSaveable { mutableStateOf(false) }
    var profileMenu by remember { mutableStateOf(false) }
    var draft by rememberSaveable { mutableStateOf<CreationDraft?>(null) }
    val drawer = rememberDrawerState(DrawerValue.Closed)
    val scope = rememberCoroutineScope()
    val snackbar = remember { SnackbarHostState() }
    val states = rememberSaveableStateHolder()
    val snapshot = model.snapshot
    BackHandler(model.screen !in roots) { if (!model.busy) model.navigate(if (model.screen == "project") "projects" else "now") }
    LaunchedEffect(model.message) { if (model.message.isNotBlank()) { snackbar.showSnackbar(model.message); model.clearMessage() } }
    ModalNavigationDrawer(drawerState = drawer, drawerContent = { ModalDrawerSheet {
        Text("ANII", Modifier.padding(24.dp), style = MaterialTheme.typography.headlineMedium)
        roots.forEach { root -> NavigationDrawerItem(label = { Text(titles[root]!!) }, selected = model.screen == root, onClick = { if (!model.busy) { model.navigate(root, if (root == "completed") "mode=all" else ""); scope.launch { drawer.close() } } }, modifier = Modifier.padding(horizontal = 12.dp)) }
    } }) {
    Scaffold(
        topBar = { TopAppBar(title = { Text(titles[model.screen] ?: "ANII", maxLines = 1) },
            navigationIcon = { if (model.screen !in roots) IconButton(onClick = { model.navigate(if (model.screen == "project") "projects" else "now") }, enabled = !model.busy) { Icon(Icons.AutoMirrored.Outlined.ArrowBack, "Back") } else IconButton(onClick = { scope.launch { drawer.open() } }) { Icon(Icons.Outlined.Menu, "Navigation") } },
            actions = {
                Box {
                    IconButton(onClick = { profileMenu = true }, enabled = !model.busy) { Icon(Icons.Outlined.Person, "Change profile") }
                    DropdownMenu(expanded = profileMenu, onDismissRequest = { profileMenu = false }) {
                        snapshot?.profiles?.forEach { profile -> DropdownMenuItem(text = { Text(profile.text("name")) }, onClick = { profileMenu = false; model.switchProfile(profile.getInt("id")) }) }
                    }
                }
                IconButton(onClick = { model.navigate("chat") }, enabled = !model.busy) { Icon(Icons.AutoMirrored.Outlined.Send, "Capture") }
                IconButton(onClick = { model.navigate("settings") }, enabled = !model.busy) { Icon(Icons.Outlined.Settings, "Settings") }
            }) },
        bottomBar = { if (model.screen in roots) NavigationBar {
            val tabs = planningTabs
            val icons = listOf(AppIcons.Bolt, Icons.Outlined.List, Icons.Outlined.CheckCircle, AppIcons.Folder, Icons.Outlined.DateRange)
            tabs.forEachIndexed { i, root -> NavigationBarItem(modifier = Modifier.testTag("tab-$root"), selected = model.screen == root, onClick = { model.navigate(root) }, enabled = !model.busy,
                icon = { Icon(icons[i], titles[root]) }, label = { Text(titles[root]!!, maxLines = 1) }) }
        } },
        floatingActionButton = { if (model.screen in listOf("now", "backlog", "projects") ||
            (model.screen == "project" && snapshot?.data?.optJSONObject("project")?.text("state") == "active")) FloatingActionButton(onClick = {
                if (snapshot != null && !model.busy) draft = CreationDraft.open(snapshot, model.screen)
                else if (snapshot == null && model.screen in listOf("now", "backlog")) {
                    draft = CreationDraft(model.screen, null, model.profileId, null, null, "")
                }
            }) { Icon(Icons.Outlined.Add, if (model.screen == "projects") "New project" else "New task") } },
        snackbarHost = { SnackbarHost(snackbar) }
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            Box(Modifier.fillMaxWidth().height(4.dp)) {
                if (model.busy || model.syncing) LinearProgressIndicator(Modifier.fillMaxWidth())
            }
            Row(Modifier.fillMaxWidth().padding(horizontal = 20.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(snapshot?.let { "Planning as ${it.profileName}" } ?: model.server, Modifier.weight(1f), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
                SyncStatus(model)
                IconButton(onClick = model::refresh, enabled = !model.busy) { Icon(Icons.Outlined.Refresh, "Refresh") }
            }
            if (model.error.isNotBlank()) ErrorBanner(model.error) { model.refresh() }
            if (snapshot == null && !model.busy && model.screen != "settings") {
                Column(Modifier.padding(24.dp)) { Text("Your server couldn’t be reached. Your saved address is retained."); TextButton(onClick = { connectionEditor = true }) { Text("Edit server URL") } }
            }
            states.SaveableStateProvider("${model.server}:${snapshot?.planId}:${model.screen}:${model.query}:${snapshot?.actorKey}:${model.profileId}") {
                when (model.screen) {
                    "settings" -> SettingsScreen(model) { connectionEditor = true }
                    "projects" -> if (snapshot != null) ProjectsScreen(model, snapshot)
                    "calendar" -> if (snapshot != null) CalendarScreen(model, snapshot)
                    "chat" -> if (snapshot != null) ChatScreen(model, snapshot)
                    "chores" -> if (snapshot != null) ChoresScreen(model, snapshot)
                    else -> if (snapshot != null) TasksScreen(model, snapshot)
                }
            }
        }
    }
    }
    LaunchedEffect(model.sharedText, snapshot?.planId, draft) {
        // Let the user type during startup. Bind the draft to the first local
        // plan before enabling Save, keeping the same dialog and text field.
        val pending = draft
        if (pending != null && pending.plan == null && snapshot != null) {
            draft = pending.copy(plan = snapshot.planId)
        } else if (draft == null && model.sharedText.isNotEmpty() && snapshot != null) {
            draft = CreationDraft.open(snapshot, "backlog", model.sharedText)
            model.sharedText = ""
        }
    }
    draft?.let { original ->
        val current = snapshot?.data?.optJSONObject("project")
        val changedPlan = snapshot != null && original.plan != null && original.plan != snapshot.planId
        val changedProfile = snapshot != null && original.profile != snapshot.profileId
        val destination = original.destination(current?.optInt("id"), current?.text("key"), current?.text("state"))
        val displaced = original.screen == "project" && destination == TaskLocation.Backlog
        val close = { draft = null }
        val notice = listOfNotNull(
            if (changedPlan) "The plan changed. Copy your draft before closing." else null,
            if (displaced) "The original project is no longer available. You can save this task in Backlog." else null,
            if (changedProfile) "The profile changed to ${snapshot.profileName}." else null,
            model.error.takeIf { it.isNotBlank() }
        ).joinToString("\n")
        TextEntryDialog(if (original.screen == "projects") "New project" else "New task", original.text,
            model.busy && snapshot != null, close, notice, original.plan != null && !changedPlan && snapshot != null,
            (if (displaced) "Save to Backlog" else "Save") + (if (changedProfile) " as ${snapshot.profileName}" else "")
        ) { title ->
            if (original.screen == "projects") model.act("create", mapOf("name" to title), "projects", "") { close() }
            else model.changeTask(null, TaskChange.create(title, destination), close)
        }
    }
    if (connectionEditor) ModalBottomSheet(onDismissRequest = { if (!model.busy) connectionEditor = false }) { ConnectionScreen(model, true) { connectionEditor = false } }
}

@Composable fun ErrorBanner(message: String, retry: () -> Unit) {
    Surface(color = MaterialTheme.colorScheme.errorContainer, modifier = Modifier.fillMaxWidth()) {
        Row(Modifier.padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(message, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
            TextButton(onClick = retry) { Text("Refresh") }
        }
    }
}

@Composable fun ConnectionScreen(model: AppModel, editing: Boolean, done: () -> Unit) {
    var url by rememberSaveable { mutableStateOf(model.server) }
    Column(Modifier.fillMaxWidth().then(if (editing) Modifier else Modifier.fillMaxHeight()).safeDrawingPadding().imePadding().verticalScroll(rememberScrollState()).padding(28.dp), verticalArrangement = Arrangement.spacedBy(20.dp)) {
        Spacer(Modifier.height(if (editing) 4.dp else 64.dp))
        Icon(AppIcons.Bolt, null, Modifier.size(48.dp), tint = MaterialTheme.colorScheme.primary)
        Text(if (editing) "Your server" else "Welcome to ANII", style = MaterialTheme.typography.headlineLarge)
        Text("Connect to your ANII server. This device remembers the address and stores shared plans for offline access.", style = MaterialTheme.typography.bodyLarge)
        OutlinedTextField(url, { url = it }, label = { Text("Server URL") }, placeholder = { Text("https://anii.example.com") }, singleLine = true, modifier = Modifier.fillMaxWidth(), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri), enabled = !model.busy)
        if (model.error.isNotBlank()) Text(model.error, color = MaterialTheme.colorScheme.error)
        Button(onClick = { model.connect(url, done) }, enabled = !model.busy && url.isNotBlank(), modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp)) { Text(if (model.busy) "Connecting…" else if (editing) "Save server" else "Connect") }
        if (editing) TextButton(onClick = done, enabled = !model.busy) { Text("Cancel") }
        Text("Use the server’s network address, not localhost. HTTP is supported for trusted local networks.", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable fun TextEntryDialog(title: String, initial: String = "", busy: Boolean, close: () -> Unit, notice: String = "", canSave: Boolean = true, saveLabel: String = "Save", save: (String) -> Unit) {
    var value by rememberSaveable { mutableStateOf(initial) }
    AlertDialog(onDismissRequest = { if (!busy) close() }, title = { Text(title) }, text = {
        Column {
            if (notice.isNotBlank()) Text(notice, color = MaterialTheme.colorScheme.error)
            OutlinedTextField(value, { value = it }, label = { Text("Title") }, modifier = Modifier.fillMaxWidth(), maxLines = 5, enabled = !busy)
        }
    },
        confirmButton = { TextButton(onClick = { save(value.trim()) }, enabled = canSave && !busy && value.isNotBlank()) { Text(saveLabel) } }, dismissButton = { TextButton(onClick = close, enabled = !busy) { Text("Cancel") } })
}
