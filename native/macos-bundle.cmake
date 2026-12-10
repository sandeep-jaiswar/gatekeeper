# Makes the macOS JNI bundle relocatable: every reference to the Lean runtime dylibs in the built libraries is
# rewritten to @loader_path, so the bundle loads from its own folder with no Lean toolchain installed.
#
# Usage: cmake -DDIR=<folder with the dylibs> -P macos-bundle.cmake
#
# Only the Lean runtime names are rewritten (libleanshared*.dylib and libInit_shared.dylib); system libraries keep
# their paths.

file(GLOB dylibs "${DIR}/*.dylib")
foreach(lib IN LISTS dylibs)
  get_filename_component(base "${lib}" NAME)
  execute_process(COMMAND install_name_tool -id "@loader_path/${base}" "${lib}" RESULT_VARIABLE status)
  if(NOT status EQUAL 0)
    message(FATAL_ERROR "install_name_tool -id failed for ${lib}")
  endif()
  execute_process(COMMAND otool -L "${lib}" OUTPUT_VARIABLE deps RESULT_VARIABLE status)
  if(NOT status EQUAL 0)
    message(FATAL_ERROR "otool -L failed for ${lib}")
  endif()
  string(REPLACE "\n" ";" lines "${deps}")
  foreach(line IN LISTS lines)
    # Dependency rows are tab-indented: "\t<install name> (compatibility version ...)". The first row is the file.
    if(line MATCHES "^\t([^ ]+)")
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
