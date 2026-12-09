package org.anii.app

import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.os.Build
import android.view.ContextThemeWrapper
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Test

class StartupThemeTest {
    private fun startupTheme(night: Boolean): ContextThemeWrapper {
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        val configuration = Configuration(app.resources.configuration)
        configuration.uiMode = (configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK.inv()) or
            if (night) Configuration.UI_MODE_NIGHT_YES else Configuration.UI_MODE_NIGHT_NO
        return ContextThemeWrapper(app.createConfigurationContext(configuration), app.applicationInfo.theme)
    }

    @Test fun darkStartupNeverUsesALightWindow() {
        val theme = startupTheme(true)
        val attrs = theme.obtainStyledAttributes(intArrayOf(android.R.attr.windowBackground, android.R.attr.windowLightStatusBar, android.R.attr.windowLightNavigationBar))
        try {
            val bitmap = Bitmap.createBitmap(2, 2, Bitmap.Config.ARGB_8888)
            attrs.getDrawable(0)!!.apply { setBounds(0, 0, 2, 2); draw(Canvas(bitmap)) }
            assertTrue("Dark-mode launch window must be dark", Color.luminance(bitmap.getPixel(0, 0)) < 0.1f)
            bitmap.recycle()
            assertFalse("Dark launch needs light status icons", attrs.getBoolean(1, false))
            assertFalse("Dark launch needs light navigation icons", attrs.getBoolean(2, false))
        } finally { attrs.recycle() }
        if (Build.VERSION.SDK_INT >= 31) {
            val splash = theme.obtainStyledAttributes(intArrayOf(android.R.attr.windowSplashScreenBackground))
            try {
                assertTrue("Android 12+ splash must define a background", splash.hasValue(0))
                assertTrue("Android 12+ splash must be dark", Color.luminance(splash.getColor(0, Color.WHITE)) < 0.1f)
            } finally { splash.recycle() }
        }
    }

    @Test fun lightStartupMatchesTheAppBackground() {
        val attrs = startupTheme(false).obtainStyledAttributes(intArrayOf(android.R.attr.windowBackground))
        try {
            val bitmap = Bitmap.createBitmap(2, 2, Bitmap.Config.ARGB_8888)
            attrs.getDrawable(0)!!.apply { setBounds(0, 0, 2, 2); draw(Canvas(bitmap)) }
            assertEquals(Color.rgb(255, 252, 240), bitmap.getPixel(0, 0))
            bitmap.recycle()
        } finally { attrs.recycle() }
    }
}
