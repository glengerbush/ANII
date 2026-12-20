@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)
package org.anii.app

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Person
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import java.time.LocalDate
import java.time.format.DateTimeFormatter

@Composable fun CalendarScreen(model: AppModel, snapshot: Snapshot) {
    val data = snapshot.data
    val byDay = remember(snapshot) { snapshot.tasks.groupBy { it.startDate } }
    val days = data.getJSONArray("days").let { a -> (0 until a.length()).map { a.getString(it) } }
    val view = data.text("view")
    val profile = data.text("selectedProfile")
    // Anchor follows the selected date across Week, Month and Profile changes.
    // Ignore a saved choice outside the current range after calendar rollover.
    var choice by rememberSaveable { mutableStateOf<String?>(null) }
    val selectedDay = choice?.takeIf { it in days } ?: data.text("anchor")
    var scheduling by rememberSaveable { mutableStateOf<String?>(null) }
    var editing by rememberSaveable { mutableStateOf<Task?>(null) }
    fun navigate(date: String = selectedDay, mode: String = view, person: String = profile) { model.navigate("calendar", "date=$date&view=$mode&profile=$person") }
    // A six-week month can fill a compact display. Keep the selected day's
    // controls and Tasks reachable in the same scroll area as the calendar.
    LazyColumn(Modifier.fillMaxSize().padding(horizontal = 16.dp)) {
        item("calendar") {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                IconButton(onClick = { navigate(data.text("previous")) }, enabled = !model.busy && data.text("previous").isNotEmpty()) { Icon(Icons.AutoMirrored.Outlined.KeyboardArrowLeft, "Previous") }
                Text(LocalDate.parse(data.text("anchor")).format(DateTimeFormatter.ofPattern("MMMM yyyy")), Modifier.weight(1f), textAlign = TextAlign.Center, style = MaterialTheme.typography.titleMedium)
                IconButton(onClick = { navigate(data.text("next")) }, enabled = !model.busy && data.text("next").isNotEmpty()) { Icon(Icons.AutoMirrored.Outlined.KeyboardArrowRight, "Next") }
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Row { FilterChip(view == "week", { navigate(mode = "week") }, { Text("Week") }); Spacer(Modifier.width(8.dp)); FilterChip(view == "month", { navigate(mode = "month") }, { Text("Month") }) }
                TextButton(onClick = { choice = snapshot.date; navigate(snapshot.date) }, enabled = !model.busy) { Text("Today") }
            }
            ChoiceMenu(snapshot.profiles.find { it.getInt("id").toString() == profile }?.text("name") ?: "Everyone", snapshot.profiles.map { it.getInt("id") to it.text("name") } + (-1 to "Everyone")) { navigate(person = if (it == -1) "all" else it.toString()) }
            Row { listOf("M", "T", "W", "T", "F", "S", "S").forEach { Text(it, Modifier.weight(1f), textAlign = TextAlign.Center, style = MaterialTheme.typography.labelSmall) } }
            val cells = List(data.optInt("leadingDays")) { "" } + days
            cells.chunked(7).forEach { week -> Row(Modifier.fillMaxWidth()) {
                repeat(7) { index ->
                    val day = week.getOrNull(index)
                    if (day.isNullOrEmpty()) {
                        Spacer(Modifier.weight(1f))
                        return@repeat
                    }
                    val scheduled = byDay[day].orEmpty().size
                    val color = if (day == selectedDay) MaterialTheme.colorScheme.primaryContainer else if (index >= 5) MaterialTheme.colorScheme.surfaceVariant else MaterialTheme.colorScheme.background
                    Column(Modifier.weight(1f).heightIn(min = 56.dp).background(color).clickable { choice = day; if (scheduled == 0) scheduling = day }.padding(vertical = 6.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                        Text(day.takeLast(2).toInt().toString(), color = if (day == snapshot.date) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface)
                        Text(if (scheduled > 0) "$scheduled" else "", style = MaterialTheme.typography.labelSmall)
                    }
                }
            } }
        }
        item("day") {
            Row(Modifier.fillMaxWidth().padding(top = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(LocalDate.parse(selectedDay).format(DateTimeFormatter.ofPattern("EEE, MMM d")), Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
                IconButton(onClick = { scheduling = selectedDay }) { Icon(Icons.Outlined.Add, "Schedule task") }
            }
        }
        val scheduled = byDay[selectedDay].orEmpty()
        if (scheduled.isEmpty()) item { Text("Tap + to schedule a task.", Modifier.padding(16.dp), color = MaterialTheme.colorScheme.onSurfaceVariant) }
        items(scheduled, key = { it.id }) { task -> ListItem(headlineContent = { Text(task.title) }, supportingContent = { Text("${task.assigneeName.ifBlank { task.assignment.label(snapshot.people) }}${if (task.completed) " · Completed" else ""}") }, modifier = Modifier.clickable { editing = task }) }
    }
    scheduling?.let { day -> ScheduleSearch(model, snapshot, day) { scheduling = null } }
    editing?.let { opened ->
        // A first sync may replace the temporary numeric ID. Keep the
        // original Schedule as the write precondition across that refresh.
        val current = snapshot.tasks.find { it.editorKey == opened.editorKey }
        val task = opened.copy(id = current?.id ?: opened.id)
        var date by rememberSaveable(task.editorKey) { mutableStateOf(task.startDate) }
        var person by rememberSaveable(task.editorKey) { mutableStateOf(task.assignment.choice) }
        ModalBottomSheet(onDismissRequest = { if (!model.busy) editing = null }, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
            Column(Modifier.verticalScroll(rememberScrollState()).padding(20.dp).padding(bottom = 20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(task.title, style = MaterialTheme.typography.titleLarge)
                if (model.error.isNotBlank()) Text(model.error, color = MaterialTheme.colorScheme.error)
                if (!task.completed) {
                    DateField("Start date", date, !model.busy) { date = it }
                    ChoiceMenu(Assignment.fromChoice(person).label(snapshot.people), Assignment.choices(snapshot.people), enabled = !model.busy) { selected ->
                        model.changeTask(task, TaskChange.assign(task.id, Assignment.fromChoice(selected), date, task.scheduleBase)) { editing = null }
                    }
                    Button(onClick = { model.changeTask(task, TaskChange.assign(task.id, Assignment.fromChoice(person), date, task.scheduleBase)) { editing = null } }, enabled = !model.busy && date.isNotBlank()) { Text("Save schedule") }
                } else Text("Completed task schedule · $date")
                TextButton(onClick = { model.changeTask(task, TaskChange.unschedule(task.id, task.scheduleBase)) { editing = null } }, enabled = !model.busy) { Text("Remove schedule") }
            }
        }
    }
}

@Composable private fun ScheduleSearch(model: AppModel, snapshot: Snapshot, day: String, close: () -> Unit) {
    var search by rememberSaveable { mutableStateOf("") }
    var assigning by rememberSaveable { mutableStateOf<String?>(null) }
    // A refresh may replace numeric IDs or assignments while filtering.
    // Keep the opening versions in memory, and save only displayed rows on rotation.
    val candidates = remember(snapshot) { snapshot.calendarCandidates }
    val opened = remember { candidates.associate { it.editorKey to it.scheduleBase } }
    fun schedule(task: Task, base: String, person: Int) {
        model.changeTask(task, TaskChange.assign(task.id, Assignment.fromChoice(person), day, base)) { close() }
    }
    ModalBottomSheet(onDismissRequest = { if (!model.busy) close() }, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
        Column(Modifier.fillMaxWidth().imePadding().padding(16.dp)) {
            Text("Schedule for $day", style = MaterialTheme.typography.titleMedium)
            OutlinedTextField(search, { search = it }, modifier = Modifier.fillMaxWidth(), label = { Text("Search tasks") }, singleLine = true)
            if (model.error.isNotBlank()) Text(model.error, color = MaterialTheme.colorScheme.error)
            LazyColumn(Modifier.heightIn(max = 420.dp).testTag("schedule-results")) {
                items(candidates.calendarMatches(search), key = { it.editorKey }) { task ->
                    val base = rememberSaveable(task.editorKey) { opened[task.editorKey] ?: task.scheduleBase }
                    ListItem(headlineContent = { Text(task.title) },
                        supportingContent = if (task.projectNames.isEmpty()) null else ({ Text(task.projectNames.joinToString(" · ")) }),
                        modifier = Modifier.clickable(enabled = !model.busy) { schedule(task, base, snapshot.profileId) }, trailingContent = {
                        Box { IconButton(onClick = { assigning = task.editorKey }, enabled = !model.busy) { Icon(Icons.Outlined.Person, "Assign to another user") }
                            DropdownMenu(assigning == task.editorKey, { assigning = null }) {
                                Assignment.choices(snapshot.people).forEach { (id, name) -> DropdownMenuItem(text = { Text(name) }, onClick = { schedule(task, base, id); assigning = null }) }
                            }
                        }
                    })
                }
            }
        }
    }
}
