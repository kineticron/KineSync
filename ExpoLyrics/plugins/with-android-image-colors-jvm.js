const { withProjectBuildGradle } = require('@expo/config-plugins');

const marker = '// KineSync image-colors JVM target';
const block = `
${marker}
// image-colors only sets matching targets on AGP < 8. On newer AGP,
// Kotlin otherwise inherits the host JDK target while Java defaults to 17.
subprojects { subproject ->
  if (subproject.name == 'react-native-image-colors') {
    subproject.plugins.withId('kotlin-android') {
      subproject.android {
        compileOptions {
          sourceCompatibility JavaVersion.VERSION_17
          targetCompatibility JavaVersion.VERSION_17
        }
      }
      subproject.tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
        compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
      }
    }
  }
}
`;

function alignImageColorsJvm(source) {
  return source.includes(marker) ? source : source.trimEnd() + '\n' + block;
}

module.exports = function withAndroidImageColorsJvm(config) {
  return withProjectBuildGradle(config, mod => {
    if (mod.modResults.language !== 'groovy') {
      throw new Error('image-colors JVM alignment requires Groovy build.gradle');
    }
    mod.modResults.contents = alignImageColorsJvm(mod.modResults.contents);
    return mod;
  });
};

module.exports.alignImageColorsJvm = alignImageColorsJvm;
