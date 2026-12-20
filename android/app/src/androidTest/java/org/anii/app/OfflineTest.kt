package org.anii.app

import androidx.test.platform.app.InstrumentationRegistry
import android.app.Application
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

/** Disposable server only. All reads and saves between sync calls are local. */
class OfflineTest {
    private val target get() = InstrumentationRegistry.getInstrumentation().targetContext

    private suspend fun withOfflinePlan(test: suspend (AppModel, Offline) -> Unit) {
        val app = target.applicationContext as Application
        val prefs = app.getSharedPreferences("connection", 0)
        val previousServer = prefs.getString("server", null)
        val previousProfile = prefs.getInt("profile", 0)
        val source = "http://10.0.2.2:5197"
        val server = "http://127.0.0.1:1"
        val repo = Offline(app, server) {}
        val original = Offline(app, source) {}
        original.sync(1)
        val state = original.state()!!.put("timeZone", "Etc/GMT+12")
        app.openOrCreateDatabase("plans.db", 0, null).use { db ->
            db.execSQL("INSERT OR REPLACE INTO plans(server,body) VALUES(?,?)", arrayOf(server,state.toString()))
        }
        prefs.edit().putString("server", server).putInt("profile", 1).commit()
        val model = withContext(Dispatchers.Main) { AppModel(app) }
        try {
            settle(model)
            test(model, repo)
        } finally {
            settle(model)
            clearFixture(server)
            prefs.edit().putString("server", previousServer).putInt("profile", previousProfile).commit()
        }
    }

    private suspend fun settle(model: AppModel) = withTimeout(20000) {
        while (withContext(Dispatchers.Main) { model.busy || model.syncing }) delay(25)
    }

    @Test fun offlineCaptureAcrossDateChange() = runBlocking {
        withOfflinePlan { model, repo ->
            val before = model.snapshot!!.date
            val state = repo.state()!!.put("timeZone", "Pacific/Kiritimati")
            target.openOrCreateDatabase("plans.db", 0, null).use { db ->
                db.execSQL("UPDATE plans SET body=? WHERE server=?", arrayOf(state.toString(), model.server))
            }
            val today = repo.view("now", "", 1)!!.date
            assertNotEquals(before, today)
            val title = "Remember " + System.currentTimeMillis()
            var visibleAtClose = false
            withContext(Dispatchers.Main) {
                model.changeTask(null, TaskChange.create(title, TaskLocation.Now)) {
                    visibleAtClose = model.snapshot!!.tasks.any { it.title == title }
                }
            }
            settle(model)
            assertEquals("", model.error)
            assertTrue("Dialog closed before local tabs were ready", visibleAtClose)
            val reopened = Offline(target, model.server) {}
            val added = reopened.view("now", "", 1)!!.tasks.single { it.title == title }
            assertEquals(today, added.startDate)
            assertTrue(added.pending)
            withContext(Dispatchers.Main) {
                model.navigate("backlog")
                assertEquals(added.id, model.snapshot!!.tasks.single { it.title == title }.id)
                model.navigate("calendar")
                assertEquals(added.id, model.snapshot!!.tasks.single { it.title == title }.id)
            }
        }
    }

    @Test fun offlineTabsAreReadyImmediately() = runBlocking {
        withOfflinePlan { model, _ ->
            withContext(Dispatchers.Main) {
                model.sync()
                assertTrue(model.syncing)
                for ((screen, field) in listOf(
                    "backlog" to "filters", "chores" to "chores", "projects" to "completedProjects",
                    "calendar" to "anchor", "now" to "dueChores"
                )) {
                    model.navigate(screen)
                    assertFalse("$screen blocked input", model.busy)
                    assertEquals(screen, model.screen)
                    assertTrue("$screen missing $field", model.snapshot?.data?.has(field) == true)
                }
            }
        }
    }

    private fun clearFixture(server: String) {
        if (target.getDatabasePath("plans.db").exists()) {
            target.openOrCreateDatabase("plans.db", 0, null).use { db ->
                db.delete("plans", "server=?", arrayOf(server))
            }
        }
    }

    @Test fun staleProjectReopenPreservesNewCompletion() = runBlocking {
        val server = "http://10.0.2.2:5197"
        clearFixture(server)
        val api = ApiClient(server, 1)
        val repo = Offline(target, server) {}
        val title = "Project turn " + System.currentTimeMillis()
        api.act("projects", "", "create", mapOf("name" to title))
        val id = api.read("projects").data.rows("projects").single { it.text("name") == title }.getInt("id")
        val query = "id=$id"
        suspend fun toggle() {
            val project = api.read("project", query).data.getJSONObject("project")
            api.act("project", query, "complete", project.projectCompletionFields())
        }
        toggle()
        repo.sync(1)
        val fields = repo.view("project", query, 1)!!.data.getJSONObject("project").projectCompletionFields()
        assertEquals(mapOf("completed" to "false", "stateVersion" to "1"), fields)
        toggle()
        toggle()
        repo.sync(1)
        val stale = runCatching { repo.save("project", query, 1, "complete", fields) }
        assertTrue(stale.exceptionOrNull()?.message?.contains("completion changed") == true)
        assertTrue(repo.review().isEmpty())
        assertEquals(3, api.read("project", query).data.getJSONObject("project").getInt("stateVersion"))
    }

    @Test fun calendarFollowsProfileSwitch() = runBlocking {
        val app = target.applicationContext as Application
        val server = "http://10.0.2.2:5197"
        val api = ApiClient(server, 1)
        val name = "Calendar Profile " + System.currentTimeMillis()
        api.act("settings", "", "createProfile", mapOf("name" to name))
        val repo = Offline(app, server) {}
        repo.sync(1)
        val person = repo.view("calendar", "", 1)!!.people.single { it.name == name }
        app.getSharedPreferences("connection", 0).edit().putString("server", server).putInt("profile", 1).commit()
        val model = withContext(Dispatchers.Main) { AppModel(app) }
        suspend fun settle() = withTimeout(20000) {
            while (withContext(Dispatchers.Main) { model.busy || model.syncing }) delay(50)
        }
        try {
            settle()
            withContext(Dispatchers.Main) { model.navigate("calendar", "date=2027-03-08&view=week&profile=1") }
            settle()
            withContext(Dispatchers.Main) { model.switchProfile(person.id) }
            settle()
            val current = model.snapshot!!
            assertEquals(person.id, current.profileId)
            assertEquals("week", current.data.text("view"))
            assertEquals("2027-03-08", current.data.text("anchor"))
            assertEquals(person.id.toString(), current.data.text("selectedProfile"))
        } finally {
            app.getSharedPreferences("connection", 0).edit().putInt("profile", 1).commit()
            api.act("settings", "", "deleteProfile", mapOf("profileId" to person.id.toString(), "confirmation" to name))
        }
    }

    @Test fun backgroundScheduleFailureKeepsLocalReceipt() = runBlocking {
        val server = "http://10.0.2.2:5197"
        clearFixture(server)
        val repo = Offline(target, server) { error("Scheduling unavailable") }
        repo.sync(1)
        val title = "Locally saved " + System.currentTimeMillis()
        val receipt = runCatching { repo.save("now", "", 1, "quickAdd", mapOf("title" to title)) }
        val reopened = Offline(target, server) {}
        assertEquals(1, reopened.view("now", "", 1)!!.tasks.count { it.title == title })
        assertTrue(receipt.getOrThrow().getBoolean("success"))
        reopened.sync(1)
        assertEquals(1, ApiClient(server, 1).read("now").tasks.count { it.title == title })
    }

    @Test fun missingUploadResultsStopSyncUntilTheSameOperationCanRetry() = runBlocking {
        val server = "http://10.0.2.2:5197"
        clearFixture(server)
        val repo = Offline(target, server) {}
        repo.sync(1)
        val title = "Receipt " + System.currentTimeMillis()
        repo.save("now", "", 1, "quickAdd", mapOf("title" to title))
        val attempts = mutableListOf<String>()
        val failure = runCatching {
            repo.sync(1) { batch ->
                attempts.add(batch)
                check(attempts.size == 1) { "Unexpected immediate retry" }
                push(batch)
                org.json.JSONObject().put("version", 1)
            }
        }.exceptionOrNull()
        assertNotNull(failure)
        assertEquals(1, attempts.size)
        assertEquals(1, repo.review().size)
        repo.sync(1) { batch ->
            assertEquals(attempts.single(), batch)
            push(batch)
        }
        assertTrue(repo.review().isEmpty())
        assertEquals(1, ApiClient(server,1).read("now").tasks.count { it.title == title })
    }

    @Test fun delayedLocalReadCannotPublishToAnotherConnection() = runBlocking {
        val app = target.applicationContext as Application
        // Separate local plans backed by the same disposable server.
        val previous = "http://10.0.2.2:05197"
        val current = "http://10.0.2.2:5197"
        val repo = Offline(app, previous) {}
        app.getSharedPreferences("connection", 0).edit().putString("server", previous).putInt("profile", 1).commit()
        val model = withContext(Dispatchers.Main) { AppModel(app) }
        val paused = CompletableDeferred<Unit>()
        val resume = CompletableDeferred<Unit>()
        suspend fun settle() {
            while (withContext(Dispatchers.Main) { model.busy || model.syncing }) delay(50)
        }
        withTimeout(30_000) {
            settle()
            val stale = async(Dispatchers.Main) {
                model.publishLocal(repo, {
                    val result = state()
                    paused.complete(Unit)
                    resume.await()
                    result
                }) { fail("Published the previous plan after switching servers") }
            }
            paused.await()
            withContext(Dispatchers.Main) { model.connect(current) }
            settle()
            assertEquals(current, model.server)
            resume.complete(Unit)
            assertFalse(stale.await())
        }
        clearFixture(previous)
    }

    @Test fun legacyCompletionUsesProfileRegistrationOnTheOriginalDay() = runBlocking {
        val server = "http://10.0.2.2:5197"
        clearFixture(server)
        val repo = Offline(target, server) {}
        val api = ApiClient(server, 1)
        val title = "Legacy " + System.currentTimeMillis()
        api.act("settings", "", "createProfile", mapOf("name" to title))
        api.act("backlog", "", "create", mapOf("title" to title))
        val id = api.read("backlog").tasks.single { it.title == title }.id.toString()
        api.act("backlog", "", "schedule", mapOf("taskId" to id, "assigneeId" to "everyone"))
        repo.sync(1)
        val peer = repo.view("now", "", 1)!!.people.single { it.name == title }
        repo.save("backlog", "", 1, "state", mapOf("id" to id, "state" to "completed"))
        val state = repo.state()!!
        state.rows("pending").single().getJSONObject("command").getJSONObject("action").remove("profilesSeen")
        val records = state.getJSONObject("records")
        val profile = records.keys().asSequence().map { records.getJSONObject(it) }
            .single { it.text("kind") == "profiles" && it.getJSONObject("value").getInt("id") == peer.id }
        suspend fun visible(created: String): Boolean {
            profile.getJSONObject("value").put("created_at", created)
            target.openOrCreateDatabase("plans.db", 0, null).use { db ->
                db.execSQL("UPDATE plans SET body=? WHERE server=?", arrayOf(state.toString(), server))
            }
            return repo.view("now", "", peer.id)!!.completedTasks.any { it.title == title }
        }
        assertFalse(visible("2099-01-01 00:00:00"))
        assertTrue(visible("2000-01-01 00:00:00"))
        clearFixture(server)
    }

    @Test fun resetOnlyDiscardsTheQuarantinedPlanThatWasReviewed() = runBlocking {
        val server = "http://10.0.2.2:5197"
        val repo = Offline(target, server) {}
        clearFixture(server)
        repo.sync(1)
        repo.save("now", "", 1, "quickAdd", mapOf("title" to "Keep my work"))
        val state = repo.state()!!.put("quarantine", true)
        fun replaceFixture() {
            target.openOrCreateDatabase("plans.db", 0, null).use { db ->
                db.execSQL("UPDATE plans SET body=? WHERE server=?", arrayOf(state.toString(), server))
            }
        }
        replaceFixture()
        val (items, first) = repo.reviewSnapshot()
        assertEquals(1, items.size)
        val pending = state.getJSONArray("pending").getJSONObject(0)
        pending.put("title", "Updated work")
        replaceFixture()
        assertTrue(runCatching { repo.reset(first!!) }.isFailure)
        assertEquals("Updated work", repo.state()!!.rows("pending").single().text("title"))
        val second = repo.reviewSnapshot().second!!
        state.put("deviceId", "replacement")
        replaceFixture()
        assertTrue(runCatching { repo.reset(second) }.isFailure)
        assertEquals("replacement", repo.state()!!.text("deviceId"))
        val current = repo.reviewSnapshot().second!!
        repo.reset(current)
        assertNull(repo.state())
        assertTrue(runCatching { repo.reset(current) }.isFailure)
    }

    @Test fun captureAcknowledgesOnlyTheExactDraftAndPreservesOrphansForExport() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val prefs = context.getSharedPreferences("test-capture",0)
        prefs.edit().clear().putString("server/1","unknown owner").commit()
        val drafts = CaptureDrafts(prefs)
        val key = captureOwner("server","plan","person")
        drafts.write(key,"one")
        val sending = drafts.read(key)
        drafts.write(key,"two")
        drafts.write(key,"one")
        drafts.acknowledge(sending)
        assertEquals("one",CaptureDrafts(prefs).read(key).text)
        assertEquals("",drafts.read(captureOwner("server","restored","person")).text)
        assertEquals("",drafts.read(captureOwner("server","plan","replacement")).text)
        assertEquals(0,drafts.export("other").length())
        assertEquals(2,drafts.export("server").length())
        drafts.acknowledge(drafts.read(key))
        assertTrue(CaptureDrafts(prefs).read(key).text.isEmpty())
        assertEquals("unknown owner",drafts.export("server").getString("legacy profile 1"))
    }

    @Test fun editingChoreAcrossFirstSyncKeepsOneDefinitionAndReviewedTitle() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val server = "http://10.0.2.2:5197"
        val api = ApiClient(server, 1)
        val repo = Offline(context, server) {}
        clearFixture(server)
        repo.sync(1)
        val title = "Dishes " + System.currentTimeMillis()
        val date = repo.view("chores","",1)!!.date
        val rule = """{"startDate":"${date}","frequency":"daily","interval":1,"weekdays":[],"monthDays":[],"months":[]}"""
        val fields = mapOf("title" to title, "notes" to "", "assigneeIds" to "[]", "rule" to rule)
        repo.save("chores","",1,"create",fields)
        val original = repo.view("chores","",1)!!.data.rows("chores").single { it.text("title") == title }
        repo.sync(1)
        val current = api.read("chores").data.rows("chores").single { it.text("title") == title }
        assertNotEquals(original.getInt("id"), current.getInt("id"))
        val restored = org.json.JSONObject(original.toString())
        repo.save("chores","",1,"edit",fields + choreEditFields(restored) + ("title" to "$title local"))
        api.act("chores","","edit",fields + choreEditFields(current) + ("title" to "$title peer"))
        repo.sync(1)
        val issue = repo.review().single()
        assertEquals("$title local", issue.text("editable"))
        repo.resolve(issue.text("id"), "mine", "$title agreed", issue.text("version"))
        repo.sync(1)
        assertTrue(repo.review().isEmpty())
        val saved = api.read("chores").data.rows("chores").single { it.text("title").startsWith(title) }
        assertEquals(current.getInt("id"), saved.getInt("id"))
        assertEquals("$title agreed", saved.text("title"))
    }

    @Test fun scheduleDraftAndProjectReuseSurvivePeerWrites() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val server = "http://10.0.2.2:5197"
        val api = ApiClient(server,1)
        val repo = Offline(context,server) {}
        clearFixture(server)
        repo.sync(1)
        val title = "Tea " + System.currentTimeMillis()
        repo.save("now","",1,"quickAdd", mapOf("title" to title))
        repo.sync(1)
        val task = repo.view("now","",1)!!.tasks.single { it.title == title }
        val id = task.id.toString()
        api.act("backlog","","schedule", mapOf("taskId" to id, "assigneeId" to "everyone"))
        repo.sync(1)
        val error = runCatching {
            repo.save("calendar","",1,"unschedule",mapOf("taskId" to id, "scheduleBase" to task.scheduleBase))
        }.exceptionOrNull()
        assertTrue(error?.message?.contains("schedule changed") == true)
        repo.save("backlog","",1,"createProjectTag",mapOf("taskId" to id,"projectName" to title))
        api.act("projects","","create",mapOf("name" to title))
        repo.sync(1)
        val issue = repo.review().first()
        repo.resolve(issue.text("id"),"reuse",issue.getJSONObject("collision").getString("reuse"),issue.text("version"))
        repo.sync(1)
        assertTrue(repo.review().isEmpty())
        val saved = api.read("now").tasks.single { it.title == title }
        assertEquals(Assignment.Everyone,saved.assignment)
        assertEquals(1,saved.projects.size)
    }

    @Test fun completedProjectsRequireReopening() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val server = "http://10.0.2.2:5197"
        val repo = Offline(context,server) {}
        clearFixture(server)
        repo.sync(1)
        val title = "Project " + System.currentTimeMillis()
        repo.save("projects","",1,"create",mapOf("name" to title))
        repo.sync(1)
        val project = repo.view("projects","",1)!!.data.rows("projects").single { it.text("name")==title }
        val query = "id=" + project.getInt("id")
        repo.save("project",query,1,"complete",mapOf("completed" to "true"))
        repo.sync(1)
        val failure = runCatching {
            repo.save("project",query,1,"create",mapOf("title" to title))
        }.exceptionOrNull()
        assertTrue("Expected reopen notice, got $failure", failure?.message?.contains("Reopen")==true)
        repo.save("project",query,1,"complete",mapOf("completed" to "false"))
        repo.save("project",query,1,"create",mapOf("title" to title))
        repo.sync(1)
        assertTrue(repo.review().isEmpty())
        assertEquals(1,ApiClient(server,1).read("project",query).tasks.count { it.title==title })
    }

    @Test fun durableEditsReplayToTheWebAndNeverCrossServers() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val server = "http://10.0.2.2:5197"
        val repo = Offline(context,server) {}
        clearFixture(server)
        repo.sync(1)
        val title = "Device ＆ 'quotes' " + System.currentTimeMillis()
        repo.save("projects","",1,"create",mapOf("name" to title))
        val project = repo.view("projects","",1)!!.data.rows("projects").first { it.text("name")==title }
        val query = "id=" + project.getInt("id")
        repo.save("project",query,1,"create",mapOf("title" to title))
        val task = repo.view("project",query,1)!!.tasks.first { it.title==title }
        repo.save("backlog","",1,"plan",mapOf("taskId" to task.id.toString(),"planned" to "true"))
        val scheduled = mutableListOf<String>()
        val reopened = Offline(context,server) { scheduled.add(it) }
        assertEquals(3,reopened.review().size)
        assertTrue(reopened.view("now","",1)!!.tasks.any { it.title==title && it.pending })
        for (screen in listOf("chores","completed","calendar","projects","backlog")) assertNotNull(reopened.view(screen,"",1))
        assertNull(Offline(context,"http://another.invalid").state())
        reopened.sync(1)
        reopened.sync(1)
        assertTrue(reopened.review().isEmpty())
        val backlog = reopened.view("backlog","",1)!!
        val selected = requireNotNull(backlog.data.rows("projects").filteredProject(project.projectFilterKey()))
        assertNotEquals(project.getInt("id"), selected.getInt("id"))
        assertTrue(selected.getInt("id") in backlog.tasks.single { it.title == title }.projects)
        val tasks = ApiClient(server,1).read("now").tasks.filter { it.title==title }
        assertEquals(1,tasks.size)
        assertEquals(1,tasks.single().projects.size)

        val taskId = tasks.single().id.toString()
        val invalid = runCatching {
            reopened.save("backlog","",1,"edit",mapOf("id" to taskId,"title" to title,"remainingHours" to "8761"))
        }.exceptionOrNull()
        assertTrue("Expected effort validation, got $invalid", invalid?.message?.contains("8760") == true)
        assertTrue(reopened.review().isEmpty())
        reopened.save("backlog","",1,"edit",mapOf("id" to taskId,"title" to "Local $title"))
        ApiClient(server,1).act("backlog","","edit",mapOf("id" to taskId,"title" to "Remote $title"))
        reopened.sync(1)
        val conflict = repo.review().single()
        assertTrue(conflict.text("server").contains("Remote $title"))
        assertEquals(listOf(server),scheduled)
        scheduled.clear()
        reopened.resolve(conflict.text("id"),"mine","Merged $title",conflict.text("version"))
        assertEquals(listOf(server),scheduled)
        Offline(context,server) {}.sync(1)
        assertTrue(repo.review().isEmpty())
        assertEquals("Merged $title",ApiClient(server,1).read("now").tasks.first { it.id.toString()==taskId }.title)

    }

    @Test fun missingAuthorDraftRequiresExplicitResubmission() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val server = "http://10.0.2.2:5197"
        val api = ApiClient(server,1)
        val repo = Offline(context,server) {}
        val name = "Sam " + System.currentTimeMillis()
        val title = "Packing for $name"
        api.act("settings","","createProfile",mapOf("name" to name))
        clearFixture(server)
        repo.sync(1)
        val profiles = repo.view("now","",1)!!.profiles
        val sam = profiles.single { it.text("name")==name }.getInt("id")
        val original = profiles.single { it.getInt("id")==1 }.text("name")
        repo.save("now","",sam,"quickAdd",mapOf("title" to title))
        api.act("settings","","deleteProfile",mapOf("profileId" to sam.toString(),"confirmation" to name))
        repo.sync(1)
        val reopened = Offline(context,server) {}
        assertTrue(reopened.view("backlog","",1)!!.tasks.any { it.title==title && it.pending })
        assertFalse(api.read("now").tasks.any { it.title==title })
        val item = reopened.review().single()
        val choice = item.getJSONObject("profileChoice")
        assertEquals("author", choice.text("role"))
        val selected = choice.rows("options").single { it.text("name")==original }
        reopened.resolve(item.text("id"),"author",selected.text("key"),item.text("version"))
        reopened.sync(1)
        assertTrue(reopened.review().isEmpty())
        assertEquals(1,api.read("now").tasks.count { it.title==title })
    }

    @Test fun largeConflictDoesNotStallOtherTasks() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val server = "http://10.0.2.2:5197"
        val api = ApiClient(server,1)
        val repo = Offline(context,server) {}
        val title = "Long notes " + System.currentTimeMillis()
        clearFixture(server)
        repo.sync(1)
        repo.save("now","",1,"quickAdd",mapOf("title" to title))
        repo.sync(1)
        val task = api.read("now").tasks.single { it.title == title }
        val fields = mapOf("id" to task.id.toString(),"title" to title)
        val local = "A".repeat(100_000)
        repo.save("backlog","",1,"edit",fields + ("details" to local))
        api.act("backlog","","edit",fields + ("details" to "{\"a\":\"a\"}\n".repeat(10_000)))
        repo.sync(1)
        val conflict = repo.review().single()
        repo.resolve(conflict.text("id"),"mine",local,conflict.text("version"))
        repo.save("now","",1,"quickAdd",mapOf("title" to "After $title"))
        val reopened = Offline(context,server) {}
        reopened.sync(1)
        assertTrue(reopened.review().isEmpty())
        val saved = api.read("now").tasks
        assertTrue(saved.single { it.id == task.id }.details == local)
        assertEquals(1,saved.count { it.title == "After $title" })
    }

    @Test fun deletedTaskIsRecoveredOnceWithQueuedWork() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val server = "http://10.0.2.2:5197"
        val api = ApiClient(server,1)
        val repo = Offline(context,server) {}
        val title = "Recovery " + System.currentTimeMillis()
        clearFixture(server)
        repo.sync(1)
        repo.save("backlog","",1,"create",mapOf("title" to title))
        repo.sync(1)
        val task = api.read("backlog").tasks.single { it.title == title }
        val id = task.id.toString()
        repo.save("backlog","",1,"plan",mapOf("taskId" to id,"planned" to "true"))
        repo.save("backlog","",1,"edit",mapOf("id" to id,"title" to "First $title"))
        val reopened = Offline(context,server) {}
        reopened.save("backlog","",1,"edit",mapOf("id" to id,"title" to "Final $title","details" to "Retained"))
        api.act("backlog","","deleteTask",mapOf("id" to id))
        reopened.sync(1)
        val status = reopened.status()
        assertEquals(3,status.pending)
        assertEquals(1,status.conflicts)
        val decision = reopened.review().single { it.optBoolean("canCopy") }
        assertEquals("Final $title",decision.text("editable"))
        reopened.resolve(decision.text("id"),"copy",decision.text("editable"),decision.text("version"))
        repo.sync(1)
        repo.sync(1)
        assertTrue(repo.review().isEmpty())
        assertEquals("Retained",api.read("now").tasks.single { it.title=="Final $title" }.details)
        assertEquals(1,api.read("backlog").tasks.count { it.title.endsWith(title) })
    }

    @Test fun draftIdentitySurvivesFirstSyncAndRejectsStaleActions() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val server = "http://10.0.2.2:5197"
        val repo = Offline(context,server) {}
        val title = "Identity " + System.currentTimeMillis()
        clearFixture(server)
        repo.sync(1)
        repo.save("backlog","",1,"create",mapOf("title" to title))
        val before = repo.view("backlog","",1)!!
        val draft = before.tasks.single { it.title == title }
        repo.sync(1)
        val current = ApiClient(server,1).read("backlog")
        val saved = current.tasks.single { it.title == title }
        assertNotEquals(draft.id, saved.id)
        assertTrue(draft.publicId.isNotBlank())
        assertTrue(before.planId.isNotBlank())
        assertEquals(before.planId,current.planId)
        assertEquals(draft.editorKey, saved.editorKey)
        val fields = mapOf("id" to saved.id.toString(), "state" to "completed",
            "planId" to before.planId, "taskKey" to draft.publicId)
        for (wrong in listOf("planId","taskKey")) {
            val result = runCatching { repo.save("backlog","",1,"state",fields + (wrong to "stale")) }
            assertTrue(result.exceptionOrNull()?.message?.contains("changed") == true)
        }
        assertTrue(repo.review().isEmpty())
        repo.save("backlog","",1,"state",fields)
        repo.sync(1)
        assertTrue(repo.review().isEmpty())
        assertTrue(ApiClient(server,1).read("backlog").completedTasks.any { it.publicId == draft.publicId })
    }

    @Test fun deletedOpenProjectReturnsToProjectsAndRetainsDraft() = runBlocking {
        val app = InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as Application
        val server = "http://10.0.2.2:5197"
        val repo = Offline(app, server) {}
        val api = ApiClient(server, 1)
        val title = "Disappearing " + System.currentTimeMillis()
        clearFixture(server)
        api.act("projects", "", "create", mapOf("name" to title))
        repo.sync(1)
        val id = repo.view("projects", "", 1)!!.data.rows("projects").single { it.text("name") == title }.text("id")
        val model = withContext(Dispatchers.Main) { AppModel(app) }
        suspend fun settle() = withTimeout(20000) {
            while (withContext(Dispatchers.Main) { model.busy || model.syncing }) delay(50)
        }
        settle()
        withContext(Dispatchers.Main) { model.connect(server) {} }
        settle()
        withContext(Dispatchers.Main) { model.navigate("project", "id=$id") }
        settle()
        assertEquals("project", model.screen)
        repo.save("project", "id=$id", 1, "create", mapOf("title" to title))
        api.act("projects", "", "delete", mapOf("id" to id))
        withContext(Dispatchers.Main) { model.sync() }
        settle()
        assertEquals("projects", model.screen)
        assertFalse(model.offline)
        assertTrue(model.error, model.error.isBlank())
        val issue = repo.review().single()
        assertTrue(issue.has("projectOptions"))
        repo.resolve(issue.text("id"), "rehome", "", issue.text("version"))
        repo.sync(1)
        assertTrue(repo.review().isEmpty())
        assertTrue(api.read("backlog").tasks.single { it.title == title }.projects.isEmpty())
    }
}
