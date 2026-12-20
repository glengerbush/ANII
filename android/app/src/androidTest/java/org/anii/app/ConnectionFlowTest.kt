package org.anii.app

import android.content.Context
import android.content.Intent
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test

/** Run against the disposable server at 10.0.2.2:5197; never a production server. */
class ConnectionFlowTest {
    @get:Rule val ui = createEmptyComposeRule()
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private fun waitFor(text: String) = ui.waitUntil(20_000) { ui.onAllNodesWithText(text, substring = true).fetchSemanticsNodes().isNotEmpty() }
    private fun scrollToText(text: String) {
        ui.waitUntil(20_000) { runCatching { ui.onNodeWithContentDescription("Refresh").assertIsEnabled() }.isSuccess }
        ui.onNode(hasScrollToIndexAction()).performScrollToNode(hasText(text))
    }
    private fun waitForSnackbar() = ui.waitUntil(10_000) { ui.onAllNodes(hasText("Saved") or hasText("Saved on this device"), useUnmergedTree = true).fetchSemanticsNodes().isEmpty() }
    private fun screenshot(name: String) {
        waitForSnackbar()
        ui.waitForIdle()
        InstrumentationRegistry.getInstrumentation().waitForIdleSync()
        Thread.sleep(500) // Allow the emulator compositor to present the verified Compose frame.
        val bitmap = InstrumentationRegistry.getInstrumentation().uiAutomation.takeScreenshot()
        val directory = java.io.File(InstrumentationRegistry.getArguments().getString("additionalTestOutputDir") ?: context.filesDir.path)
        directory.mkdirs()
        java.io.File(directory, "${System.currentTimeMillis()}-review-$name.png").outputStream().use { bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it) }
        bitmap.recycle()
    }
    private fun clearStartDate() {
        // The keyboard can move the sheet between scrolling and dispatching a tap.
        ui.onNodeWithContentDescription("Clear Start date").performScrollTo().assertIsEnabled()
            .performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.OnClick)
    }
    private fun keepChangesAfterBack() {
        val date = ui.onNodeWithText("Start date: Not set")
        val keep = ui.onNodeWithText("Keep editing")
        fun pressBack() {
            val driver = InstrumentationRegistry.getInstrumentation()
            // On soft-keyboard devices the first Back can dismiss the IME.
            // Only send another if the editor is still visible without the prompt.
            driver.sendKeyDownUpSync(android.view.KeyEvent.KEYCODE_BACK)
            ui.waitForIdle()
            if (ui.onAllNodesWithText("Keep editing").fetchSemanticsNodes().isEmpty()) {
                date.assertIsDisplayed()
                driver.sendKeyDownUpSync(android.view.KeyEvent.KEYCODE_BACK)
            }
            ui.waitUntil(10_000) { runCatching { keep.assertIsDisplayed() }.isSuccess }
        }
        ui.waitUntil(10_000) { runCatching { date.performScrollTo().assertIsDisplayed() }.isSuccess }
        pressBack()
        keep.performClick()
        ui.waitUntil(10_000) {
            ui.onAllNodesWithText("Keep editing").fetchSemanticsNodes().isEmpty() &&
                runCatching { date.performScrollTo().assertIsDisplayed().assertIsEnabled() }.isSuccess
        }
        pressBack()
        ui.onNodeWithText("Discard").performClick()
        ui.waitUntil(10_000) { ui.onAllNodesWithText("Start date: Not set").fetchSemanticsNodes().isEmpty() }
    }
    @Test fun canStartTypingBeforeThePlanIsReady() {
        val prefs = context.getSharedPreferences("connection", 0)
        val previous = prefs.getString("server", null)
        val profile = prefs.getInt("profile", 0)
        val body = kotlinx.coroutines.runBlocking {
            ApiClient("http://10.0.2.2:5197", 1).read("now").raw.toString().toByteArray()
        }
        // Hold the initial read until the user has already entered the title.
        java.net.ServerSocket(0, 1, java.net.InetAddress.getByName("127.0.0.1")).use { listener ->
            listener.soTimeout = 10000
            prefs.edit().putString("server", "http://127.0.0.1:${listener.localPort}").putInt("profile", 1).commit()
            try {
                ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java)).use {
                    listener.accept().use { client ->
                        client.soTimeout = 10000
                        val request = client.getInputStream().bufferedReader()
                        while (!request.readLine().isNullOrBlank()) Unit
                        ui.onNodeWithContentDescription("New task").performClick()
                        ui.onNodeWithText("Title").performTextInput("Buy oranges")
                        ui.onNodeWithText("Save").assertIsNotEnabled()
                        val header = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n"
                        client.getOutputStream().write(header.toByteArray() + body)
                    }
                    listener.close()
                    ui.waitUntil(10000) { runCatching { ui.onNodeWithText("Save").assertIsEnabled() }.isSuccess }
                    ui.onNodeWithText("Buy oranges").assertIsDisplayed()
                }
            } finally {
                prefs.edit().putString("server", previous).putInt("profile", profile).commit()
            }
        }
    }

    @Test fun calendarRetainsSelectedDayAcrossModes() {
        val server = "http://10.0.2.2:5197"
        context.getSharedPreferences("connection", Context.MODE_PRIVATE).edit().putString("server", server).putInt("profile", 1).commit()
        val title = "Calendar " + System.currentTimeMillis()
        val day = kotlinx.coroutines.runBlocking {
            val api = ApiClient(server, 1)
            api.act("backlog", "", "create", mapOf("title" to title))
            val data = api.read("backlog")
            val today = java.time.LocalDate.parse(data.date)
            val target = today.withDayOfMonth(if (today.dayOfMonth > 15) 8 else 23)
            val id = data.tasks.single { it.title == title }.id
            api.act("backlog", "", "schedule", mapOf("taskId" to id.toString(), "assigneeId" to "1", "startDate" to target.toString()))
            Offline(context, server) {}.sync(1)
            target.dayOfMonth.toString()
        }
        ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java)).use {
            waitFor("Planning as")
            ui.onNodeWithTag("tab-calendar").performClick()
            waitFor("Today")
            ui.onNodeWithText(day).performScrollTo().performClick()
            scrollToText(title)
            for (mode in listOf("Week", "Month")) {
                ui.onNodeWithText(mode).performScrollTo().performClick()
                ui.waitUntil(10_000) { runCatching { ui.onNodeWithText(mode).assertIsSelected() }.isSuccess }
                scrollToText(title)
            }
        }
    }

    @Test fun newChoreCanRecoverFromDeletedParticipant() {
        val server = "http://10.0.2.2:5197"
        context.getSharedPreferences("connection", Context.MODE_PRIVATE).edit().putString("server", server).putInt("profile", 1).commit()
        val api = ApiClient(server, 1)
        val title = "Dirty dishes " + System.currentTimeMillis()
        val profile = "Peer" + System.currentTimeMillis()
        val person = kotlinx.coroutines.runBlocking {
            api.act("settings", "", "createProfile", mapOf("name" to profile))
            val repo = Offline(context, server) {}
            repo.sync(1)
            repo.view("chores", "", 1)!!.people.single { it.name == profile }.id
        }
        ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java)).use { activity ->
            waitFor("Planning as")
            ui.onNodeWithTag("tab-chores").performClick()
            waitFor("New chore")
            ui.onNodeWithText("New chore").performClick()
            ui.onNodeWithText("Chore name").performTextInput(title)
            ui.onNodeWithText(profile).performScrollTo().performClick().assertIsSelected()
            activity.moveToState(androidx.lifecycle.Lifecycle.State.STARTED)
            kotlinx.coroutines.runBlocking {
                api.act("settings", "", "deleteProfile", mapOf("profileId" to person.toString(), "confirmation" to profile))
            }
            activity.moveToState(androidx.lifecycle.Lifecycle.State.RESUMED)
            ui.waitUntil(20_000) { ui.onAllNodesWithText(profile).fetchSemanticsNodes().isEmpty() }
            ui.onNodeWithText("Save chore").assertIsNotEnabled()
            ui.onNodeWithText("Remove deleted profile").performScrollTo().performClick()
            ui.onNodeWithText("Save chore").performScrollTo().assertIsEnabled().performClick()
            scrollToText(title)
        }
    }

    @Test fun deletedProfileDoesNotLeaveInvisibleBacklogFilters() {
        val server = "http://10.0.2.2:5197"
        context.getSharedPreferences("connection", Context.MODE_PRIVATE).edit().putString("server", server).putInt("profile", 1).commit()
        val title = "Unassigned " + System.currentTimeMillis()
        val profile = "Peer" + System.currentTimeMillis()
        val api = ApiClient(server, 1)
        val profileId = kotlinx.coroutines.runBlocking {
            api.act("settings", "", "createProfile", mapOf("name" to profile))
            api.act("backlog", "", "create", mapOf("title" to title))
            val repo = Offline(context, server) {}
            repo.sync(1)
            repo.view("backlog", "", 1)!!.people.single { it.name == profile }.id
        }
        ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java)).use { activity ->
            waitFor("Planning as")
            ui.onNodeWithTag("tab-backlog").performClick()
            scrollToText(title)
            for (label in listOf("Assigned to", "Created by")) {
                ui.onNodeWithText("$label: All").performClick()
                ui.onNodeWithText(profile).performClick()
                ui.onNodeWithText("$label: $profile").assertExists()
            }
            ui.onNodeWithText(title).assertDoesNotExist()
            activity.moveToState(androidx.lifecycle.Lifecycle.State.STARTED)
            kotlinx.coroutines.runBlocking {
                api.act("settings", "", "deleteProfile", mapOf("profileId" to profileId.toString(), "confirmation" to profile))
            }
            activity.moveToState(androidx.lifecycle.Lifecycle.State.RESUMED)
            waitFor("Assigned to: All")
            ui.onNodeWithText("Created by: All").assertExists()
            scrollToText(title)
            val calendar = kotlinx.coroutines.runBlocking {
                Offline(context, server) {}.view("calendar", "profile=$profileId", 1)!!
            }
            assertEquals("1", calendar.data.text("selectedProfile"))
        }
    }

    @Test fun renameDraftsSurviveRecreation() {
        val server = "http://10.0.2.2:5197"
        context.getSharedPreferences("connection", Context.MODE_PRIVATE).edit().putString("server", server).putInt("profile", 1).commit()
        val title = "Rename " + System.currentTimeMillis()
        kotlinx.coroutines.runBlocking {
            ApiClient(server, 1).act("projects", "", "create", mapOf("name" to title))
            Offline(context, server) {}.sync(1)
        }
        ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java)).use { activity ->
            waitFor("Planning as")
            ui.onNodeWithTag("tab-projects").performClick()
            scrollToText(title)
            ui.onNode(hasContentDescription("Rename project") and hasAnyAncestor(hasClickAction() and hasAnyDescendant(hasText(title))), useUnmergedTree = true)
                .performClick()
            ui.onNodeWithText("Title").performTextReplacement("$title draft")
            activity.recreate()
            ui.onNodeWithText("$title draft").assertExists()
            ui.onNodeWithText("Save", useUnmergedTree = true).performClick()
            scrollToText("$title draft")
            ui.onNodeWithContentDescription("Settings").performClick()
            waitFor("Add profile")
            ui.onNodeWithText("Add profile").performScrollTo().performClick()
            ui.onNodeWithText("Title").performTextInput("New profile draft")
            activity.recreate()
            ui.onNodeWithText("New profile draft").assertExists()
            ui.onNodeWithText("Cancel").performClick()
            ui.onAllNodesWithText("Rename").onFirst().performScrollTo().performClick()
            ui.onNodeWithText("Title").performTextReplacement("Rename profile draft")
            activity.recreate()
            ui.onNodeWithText("Rename profile draft").assertExists()
            ui.onNodeWithText("Cancel").performClick()
        }
    }

    @Test fun scheduleDraftCanBeDiscardedWithoutLosingTaskEditsAfterPeerCompletes() {
        val server = "http://10.0.2.2:5197"
        context.getSharedPreferences("connection", Context.MODE_PRIVATE).edit().putString("server", server).putInt("profile", 1).commit()
        val title = "Peer completes " + System.currentTimeMillis()
        val api = ApiClient(server, 1)
        val task = kotlinx.coroutines.runBlocking {
            api.act("now", "", "quickAdd", mapOf("title" to title))
            val repo = Offline(context, server) {}
            repo.sync(1)
            repo.view("now", "", 1)!!.tasks.single { it.title == title }
        }
        ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java)).use { activity ->
            waitFor("Planning as")
            scrollToText(title)
            ui.onNodeWithText(title).performClick()
            waitFor("Task details")
            ui.onNodeWithText("Title").performTextReplacement("$title draft")
            clearStartDate()
            activity.moveToState(androidx.lifecycle.Lifecycle.State.STARTED)
            kotlinx.coroutines.runBlocking {
                api.act("backlog", "", "state", mapOf("id" to task.id.toString(), "state" to "completed"))
            }
            activity.moveToState(androidx.lifecycle.Lifecycle.State.RESUMED)
            waitFor("Completed · Started")
            ui.onNodeWithText("Save task").assertIsNotEnabled()
            ui.onNodeWithText("Discard schedule changes").performScrollTo().performClick()
            ui.onNodeWithText("Save task").performScrollTo().assertIsEnabled().performClick()
            ui.waitUntil(20_000) { ui.onAllNodesWithText("Task details").fetchSemanticsNodes().isEmpty() }
            kotlinx.coroutines.runBlocking {
                val saved = Offline(context, server) {}.view("backlog", "", 1)!!.completedTasks.single { it.id == task.id }
                assertEquals("$title draft", saved.title)
                assertEquals(task.schedule, saved.schedule)
            }
        }
    }

    @Test fun keepEditingAfterBackRestoresTask() {
        val server = "http://10.0.2.2:5197"
        context.getSharedPreferences("connection", Context.MODE_PRIVATE).edit().putString("server", server).putInt("profile", 1).commit()
        val title = "Edit schedule " + System.currentTimeMillis()
        kotlinx.coroutines.runBlocking {
            ApiClient(server, 1).act("now", "", "quickAdd", mapOf("title" to title))
            Offline(context, server) {}.sync(1)
        }
        ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java)).use {
            waitFor("Planning as")
            scrollToText(title)
            ui.onNodeWithText(title).performClick()
            waitFor("Task details")
            clearStartDate()
            keepChangesAfterBack()
        }
    }
    @Test fun keepEditingAfterBackRestoresChore() {
        val server = "http://10.0.2.2:5197"
        context.getSharedPreferences("connection", Context.MODE_PRIVATE).edit().putString("server", server).putInt("profile", 1).commit()
        ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java)).use {
            waitFor("Planning as")
            ui.onNodeWithTag("tab-chores").performClick()
            waitFor("New chore")
            ui.onNodeWithText("New chore").performClick()
            waitFor("Start date")
            clearStartDate()
            keepChangesAfterBack()
        }
    }
    @Test fun longNamesKeepProjectTasksReachable() {
        val server = "http://10.0.2.2:5197"
        val api = ApiClient(server, 1)
        context.getSharedPreferences("connection", Context.MODE_PRIVATE).edit().putString("server", server).putInt("profile", 1).commit()
        val title = "Project task " + System.currentTimeMillis()
        val project = title + " long".repeat(145)
        val id = kotlinx.coroutines.runBlocking {
            api.act("projects", "", "create", mapOf("name" to project))
            val id = api.read("projects").data.rows("projects").single { it.text("name") == project }.getInt("id")
            api.act("project", "id=$id", "create", mapOf("title" to title))
            Offline(context, server) {}.sync(1)
            id
        }
        ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java)).use { activity ->
            waitFor("Planning as")
            ui.waitUntil(20_000) { runCatching { ui.onNodeWithContentDescription("Refresh").assertIsEnabled() }.isSuccess }
            activity.onActivity { androidx.lifecycle.ViewModelProvider(it)[AppModel::class.java].navigate("project", "id=$id") }
            waitFor("Mark complete")
            ui.onNode(hasScrollToIndexAction()).assertIsDisplayed()
            scrollToText(title)
            ui.onNodeWithText(title).assertIsDisplayed()
        }
    }
    @Test fun savingPrioritiesLeavesNewerCapacityIntact() {
        val server = "http://10.0.2.2:5197"
        val api = ApiClient(server, 1)
        context.getSharedPreferences("connection", Context.MODE_PRIVATE).edit().putString("server",server).putInt("profile",1).commit()
        val settings = kotlinx.coroutines.runBlocking { api.read("settings").raw.getJSONObject("settings") }
        val before = settings.text("daily_capacity_minutes")
        val after = if (before == "321") "322" else "321"
        val priorities = "Priority " + System.currentTimeMillis()
        try {
            ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java)).use {
                waitFor("Planning as")
                ui.onNodeWithContentDescription("Settings").performClick()
                waitFor("Current priorities")
                ui.onNodeWithText("Current priorities").performScrollTo().performTextReplacement(priorities)
                kotlinx.coroutines.runBlocking { api.act("settings", "", "save", mapOf("dailyCapacity" to after)) }
                ui.onNodeWithText("Save preferences").performScrollTo().performClick()
                waitFor("Saved")
                val stored = kotlinx.coroutines.runBlocking { api.read("settings").raw.getJSONObject("settings") }
                assertEquals(priorities, stored.text("current_priorities"))
                assertEquals(after, stored.text("daily_capacity_minutes"))
                ui.onNodeWithText(after).assertExists()
            }
        } finally {
            kotlinx.coroutines.runBlocking { api.act("settings", "", "save", mapOf("dailyCapacity" to before, "currentPriorities" to settings.text("current_priorities"))) }
        }
    }
    @Test fun longWarningKeepsNowControlsReachable() {
        val server = "http://10.0.2.2:5197"
        val api = ApiClient(server, 1)
        context.getSharedPreferences("connection", Context.MODE_PRIVATE).edit().putString("server",server).putInt("profile",1).commit()
        val title = "Overdue " + System.currentTimeMillis()
        val ids = kotlinx.coroutines.runBlocking {
            val created = (1..3).map { index ->
                val name = "$title $index" + " task".repeat(125)
                api.act("now", "", "quickAdd", mapOf("title" to name))
                val id = api.read("now").tasks.single { it.title == name }.id.toString()
                api.act("backlog", "", "edit", mapOf("id" to id, "title" to name, "dueAt" to "2001-01-01"))
                id
            }
            Offline(context, server) {}.sync(1)
            created
        }
        try {
            ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java)).use {
                waitFor("Needs attention")
                ui.onNode(hasScrollToIndexAction()).assertIsDisplayed()
                scrollToText("Queue")
                ui.onNodeWithText("Queue").assertIsDisplayed()
            }
        } finally {
            kotlinx.coroutines.runBlocking {
                for (id in ids) api.act("backlog", "", "deleteTask", mapOf("id" to id))
            }
        }
    }
    @Test fun connectsPersistsAcrossRecreationCreatesTasksAndKeepsUrlAfterFailedEdit() {
        val prefs = context.getSharedPreferences("connection", Context.MODE_PRIVATE)
        prefs.edit().clear().commit()
        ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java)).use { activity ->
            ui.onNodeWithText("Welcome to ANII").assertIsDisplayed()
            screenshot("welcome")
            ui.onNodeWithText("Server URL").performTextInput("http://10.0.2.2:5197")
            // On compact displays the software keyboard covers the connection button.
            ui.onNodeWithText("Connect", useUnmergedTree = true).performScrollTo().performClick()
            waitFor("Planning as")
            assertEquals("http://10.0.2.2:5197", prefs.getString("server", null))
            activity.recreate()
            waitFor("Planning as")
            ui.onNodeWithText("Welcome to ANII").assertDoesNotExist()
            ui.onNodeWithContentDescription("New task").performClick()
            val task = "Android smoke ${System.currentTimeMillis()}"
            ui.onNodeWithText("Title").performTextInput(task)
            ui.onNodeWithText("Save", useUnmergedTree = true).performClick()
            scrollToText(task)
            screenshot("now")
            ui.onNodeWithTag("tab-projects").performClick()
            ui.waitUntil(15_000) { ui.onAllNodesWithContentDescription("New project").fetchSemanticsNodes().isNotEmpty() }
            ui.onNodeWithContentDescription("New project").performClick()
            val project = "Android project ${System.currentTimeMillis()}"
            ui.onNodeWithText("Title").performTextInput(project)
            ui.onNodeWithText("Save", useUnmergedTree = true).performClick()
            // The creation dialog also contains this text while the save is in flight.
            // Wait for the list to be interactive before opening the new Project.
            scrollToText(project)
            ui.onNodeWithText(project).performClick()
            waitFor("Mark complete")
            screenshot("project")
            ui.onNodeWithText("Mark complete").performClick()
            waitFor("Reopen project")
            ui.onNodeWithText("Reopen project").performClick()
            waitFor("Mark complete")
            ui.onNodeWithContentDescription("Back").performClick()
            waitFor(project)
            ui.onNodeWithTag("tab-calendar").performClick()
            waitFor("Today")
            ui.onNode(hasScrollToIndexAction()).performScrollToNode(hasContentDescription("Schedule task"))
            screenshot("calendar")
            ui.onNodeWithContentDescription("Schedule task").performClick()
            ui.onNodeWithText("Search tasks").performTextInput(task)
            waitFor(task)
            ui.onNode(hasText(task) and hasAnyAncestor(hasTestTag("schedule-results"))).performClick()
            ui.waitUntil(15_000) { ui.onAllNodesWithText("Search tasks").fetchSemanticsNodes().isEmpty() }
            ui.onNodeWithTag("tab-now").assertIsEnabled().performClick().assertIsSelected()
            scrollToText(task)
            // The Calendar save banner can still cover the last row on a compact screen.
            waitForSnackbar()
            ui.onNodeWithContentDescription("Complete $task")
                .performScrollTo().assertIsDisplayed().assertIsEnabled().performClick()
            waitFor("Show completed")
            ui.onNodeWithContentDescription("Navigation").performClick()
            ui.onNodeWithText("Completed", useUnmergedTree = true).performClick()
            scrollToText(task)
            ui.onNodeWithContentDescription("Settings").performClick()
            waitFor("Edit server URL")
            screenshot("settings")
            ui.onNodeWithText("Edit server URL").performClick()
            ui.onNodeWithText("Server URL").performTextReplacement("http://127.0.0.1:1")
            ui.onNodeWithText("Save server").performScrollTo().performClick()
            waitFor("Failed to connect")
            assertEquals("http://10.0.2.2:5197", prefs.getString("server", null))
            ui.onNodeWithText("Cancel").performClick()
        }
        ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java)).use {
            waitFor("Planning as")
            ui.onNodeWithText("Welcome to ANII").assertDoesNotExist()
        }
    }
    @Test fun taskAndCalendarEditorsSurviveRecreationWithTheirOwner() {
        val server = "http://10.0.2.2:5197"
        context.getSharedPreferences("connection", Context.MODE_PRIVATE).edit().putString("server",server).putInt("profile",1).commit()
        val title = "Restore editor " + System.currentTimeMillis()
        kotlinx.coroutines.runBlocking {
            val repo = Offline(context,server) {}
            repo.sync(1)
            repo.save("now","",1,"quickAdd",mapOf("title" to title))
            repo.sync(1)
        }
        ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java)).use { activity ->
            waitFor("Planning as")
            scrollToText(title)
            ui.onNodeWithText(title).performClick()
            waitFor("Task details")
            ui.onNodeWithText("Title").performTextReplacement("$title draft")
            activity.recreate()
            waitFor("Task details")
            ui.onNodeWithText("$title draft").assertExists()
            ui.onNodeWithText("Save task").performScrollTo().performClick()
            ui.waitUntil(20_000) { ui.onAllNodesWithText("Task details").fetchSemanticsNodes().isEmpty() }
            scrollToText("$title draft")
            ui.onNodeWithTag("tab-calendar").performClick()
            waitFor("Today")
            scrollToText("$title draft")
            // The save snackbar can cover the last calendar row on small screens.
            waitForSnackbar()
            ui.onNodeWithText("$title draft").performClick()
            waitFor("Remove schedule")
            ui.onNodeWithContentDescription("Clear Start date").performClick()
            activity.recreate()
            waitFor("Remove schedule")
            ui.onNodeWithText("Start date: Not set").assertExists()
            ui.onNodeWithText("Save schedule").assertIsNotEnabled()
        }
    }
    @Test fun calendarSearchKeepsObservedAssignmentThroughResume() {
        val server = "http://10.0.2.2:5197"
        val api = ApiClient(server, 1)
        context.getSharedPreferences("connection", Context.MODE_PRIVATE).edit().putString("server",server).putInt("profile",1).commit()
        val title = "Guard schedule " + System.currentTimeMillis()
        val task = kotlinx.coroutines.runBlocking {
            api.act("backlog", "", "create", mapOf("title" to title))
            val repo = Offline(context, server) {}
            repo.sync(1)
            repo.view("calendar", "", 1)!!.calendarCandidates.single { it.title == title }
        }
        ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java)).use { activity ->
            waitFor("Planning as")
            ui.onNodeWithTag("tab-calendar").performClick()
            waitFor("Today")
            ui.onNode(hasScrollToIndexAction()).performScrollToNode(hasContentDescription("Schedule task"))
            ui.onNodeWithContentDescription("Schedule task").performClick()
            ui.onNodeWithText("Search tasks").performTextInput(title)
            val result = ui.onNode(hasText(title) and hasAnyAncestor(hasTestTag("schedule-results")))
            result.assertExists()
            activity.moveToState(androidx.lifecycle.Lifecycle.State.STARTED)
            kotlinx.coroutines.runBlocking {
                api.act("backlog", "", "schedule", mapOf("taskId" to task.id.toString(), "assigneeId" to "everyone"))
            }
            activity.moveToState(androidx.lifecycle.Lifecycle.State.RESUMED)
            ui.waitUntil(20_000) {
                var refreshed = false
                activity.onActivity {
                    val model = androidx.lifecycle.ViewModelProvider(it)[AppModel::class.java]
                    refreshed = model.snapshot?.calendarCandidates?.any { t ->
                        t.id == task.id && t.assignment == Assignment.Everyone
                    } == true
                }
                refreshed
            }
            result.performClick()
            waitFor("schedule changed")
            ui.onNodeWithText("Search tasks").assertExists()
            kotlinx.coroutines.runBlocking {
                assertEquals(Assignment.Everyone, api.read("backlog").tasks.single { it.id == task.id }.assignment)
            }
        }
    }
    @Test fun createsAndCompletesRecurringChoreFromNow() {
        context.getSharedPreferences("connection", Context.MODE_PRIVATE).edit().putString("server", "http://10.0.2.2:5197").putInt("profile", 1).commit()
        ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java)).use {
            waitFor("Planning as")
            ui.onNodeWithTag("tab-chores").performClick()
            waitFor("New chore")
            ui.onNodeWithText("New chore").performClick()
            val title = "Android dishes ${System.currentTimeMillis()}"
            ui.onNodeWithText("Chore name").performTextInput(title)
            screenshot("chore-editor")
            ui.onNodeWithText("Save chore").performScrollTo().performClick()
            scrollToText(title)
            screenshot("chores")
            ui.onNodeWithTag("tab-now").performClick()
            scrollToText(title)
            screenshot("now-chores")
            ui.onNodeWithContentDescription("Complete chore: $title").performScrollTo().performClick()
            ui.waitUntil(20_000) { ui.onAllNodesWithText(title).fetchSemanticsNodes().isEmpty() }
            ui.onNodeWithTag("tab-chores").performClick()
            waitFor("New chore")
            waitForSnackbar()
            ui.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("Show completed chores"))
            ui.onNodeWithText("Show completed chores").performScrollTo().performClick()
            waitFor("Hide completed chores")
            ui.onNode(hasScrollToIndexAction()).performScrollToIndex(0).performScrollToNode(hasContentDescription("Reopen chore: $title"))
            ui.onNodeWithContentDescription("Reopen chore: $title").assertIsDisplayed()
            screenshot("completed-chores")
        }
    }
}
