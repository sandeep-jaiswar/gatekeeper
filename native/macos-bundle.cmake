# Makes the macOS JNI bundle relocatable: every reference to the Lean runtime dylibs in the built libraries is
# rewritten to @loader_path, so the bundle loads from its own folder with no Lean toolchain installed.
#
# Usage: cmake -DDIR=<folder with the dylibs> -P macos-bundle.cmake
#
# Only absolute references to the Lean runtime names (libleanshared*.dylib and libInit_shared.dylib, as the toolchain
# recorded them) are rewritten; system libraries keep their paths.
#
# The install ids of the Lean dylibs are left as shipped. Lean's prebuilt dylibs have no header padding, so
# install_name_tool cannot lengthen their ids ("larger updated load commands do not fit"). The loader opens the runtime
# dylibs by explicit path before the JNI library, so the ids are not consulted. A rewrite only ever shortens a path
# (@loader_path/<name> is shorter than an absolute toolchain path), so it fits in place.

file(GLOB dylibs "${DIR}/*.dylib")
foreach(lib IN LISTS dylibs)
  execute_process(COMMAND otool -L "${lib}" OUTPUT_VARIABLE deps RESULT_VARIABLE status)
  if(NOT status EQUAL 0)
    message(FATAL_ERROR "otool -L failed for ${lib}")
  endif()
  string(REPLACE "\n" ";" lines "${deps}")
  foreach(line IN LISTS lines)
    # Dependency rows are tab-indented: "\t<install name> (compatibility version ...)". The first row is the file.
    if(line MATCHES "^\t(/[^ ]+)")
      set(dep "${CMAKE_MATCH_1}")
      get_filename_component(depname "${dep}" NAME)
      if(depname MATCHES "^libleanshared.*\\.dylib$" OR depname STREQUAL "libInit_shared.dylib")
        if(NOT dep STREQUAL "@loader_path/${depname}")
          execute_process(COMMAND install_name_tool -change "${dep}" "@loader_path/${depname}" "${lib}"
            RESULT_VARIABLE status)
          if(NOT status EQUAL 0)
            message(FATAL_ERROR "install_name_tool -change failed for ${dep} in ${lib}")
          endif()
        endif()
      endif()
    endif()
  endforeach()
endforeach()
