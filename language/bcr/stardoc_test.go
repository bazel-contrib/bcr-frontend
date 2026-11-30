package bcr

import (
	"flag"
	"net/http"
	"net/http/httptest"
	"testing"

	bzpb "github.com/bazel-contrib/bcr-frontend/build/stack/bazel/registry/v1"
)

func TestPrepareBzlRepositoriesRefreshSourceURLs(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodHead {
			t.Errorf("request method = %s, want HEAD", r.Method)
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer server.Close()

	for _, tc := range []struct {
		name      string
		args      []string
		wantRepos int
		wantCode  int32
	}{
		{name: "cached", wantRepos: 2, wantCode: http.StatusOK},
		{name: "refresh", args: []string{"--refresh-source-urls"}, wantRepos: 0, wantCode: http.StatusNotFound},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ext := NewLanguage().(*bcrExtension)
			flags := flag.NewFlagSet("bcr", flag.ContinueOnError)
			ext.RegisterFlags(flags, "update", nil)
			if err := flags.Parse(tc.args); err != nil {
				t.Fatal(err)
			}

			localURL := server.URL + "/local.tar.gz"
			backupURL := server.URL + "/snapshot.tar.gz"
			for name, url := range map[string]string{"local": localURL, "snapshot": backupURL} {
				id := newModuleID(name, "1.0.0")
				version := &bzpb.ModuleVersion{Name: name, Version: "1.0.0"}
				source := &bzpb.ModuleSource{Url: url}
				ext.moduleIDsBySourceUrl[url] = []moduleID{id}
				ext.moduleSourceRules[id] = newProtoRule(makeModuleSourceRule(version, source, "source.json"), source)
			}
			ext.resourceStatusByUrl[localURL] = &bzpb.ResourceStatus{Url: localURL, Code: http.StatusOK}
			ext.backupRegistry = &bzpb.Registry{Modules: []*bzpb.Module{{
				Name: "snapshot",
				Versions: []*bzpb.ModuleVersion{{
					Version: "1.0.0",
					Source: &bzpb.ModuleSource{
						Url:       backupURL,
						UrlStatus: &bzpb.ResourceStatus{Url: backupURL, Code: http.StatusOK},
					},
				}},
			}}}

			if repos := ext.prepareBzlRepositories(); len(repos) != tc.wantRepos {
				t.Errorf("generated %d repositories, want %d", len(repos), tc.wantRepos)
			}
			for _, url := range []string{localURL, backupURL} {
				if got := ext.resourceStatusByUrl[url].GetCode(); got != tc.wantCode {
					t.Errorf("status for %s = %d, want %d", url, got, tc.wantCode)
				}
			}
		})
	}
}

func TestMakeOverlayBzlRepository(t *testing.T) {
	const (
		moduleName    = "colordiff"
		moduleVersion = "1.0.22"
		registryRoot  = "data/bazel-central-registry"
	)
	lbl := makeBzlRepositoryModulesLabel(moduleName, moduleVersion)
	r := makeOverlayBzlRepository(lbl, moduleName, moduleVersion, registryRoot)

	if got, want := r.Kind(), starlarkRepositoryLocalKind; got != want {
		t.Errorf("kind = %q, want %q", got, want)
	}
	if got, want := r.Name(), "bzl.colordiff---1.0.22"; got != want {
		t.Errorf("name = %q, want %q", got, want)
	}
	if got, want := r.AttrString("path"), "data/bazel-central-registry/modules/colordiff/1.0.22/overlay"; got != want {
		t.Errorf("path = %q, want %q", got, want)
	}
	if got, want := r.AttrString("build_file_generation"), "preserve"; got != want {
		t.Errorf("build_file_generation = %q, want %q", got, want)
	}
	if got := r.AttrStrings("languages"); len(got) != 1 || got[0] != starlarkRepositoryLanguageName {
		t.Errorf("languages = %v, want [%q]", got, starlarkRepositoryLanguageName)
	}
	if got := r.AttrStrings("build_directives"); len(got) != 1 || got[0] != "gazelle:starlarkrepository_root" {
		t.Errorf("build_directives = %v, want [gazelle:starlarkrepository_root]", got)
	}
	// The local kind must NOT carry archive-only attrs.
	if got := r.AttrStrings("urls"); len(got) != 0 {
		t.Errorf("urls should be empty on local kind, got %v", got)
	}
	if got := r.AttrString("strip_prefix"); got != "" {
		t.Errorf("strip_prefix should be empty on local kind, got %q", got)
	}
}

func TestMakeBzlRepository(t *testing.T) {
	lbl := makeBzlRepositoryModulesLabel("pahole", "1.31")
	module := &bzpb.ModuleVersion{Name: "pahole", Version: "1.31"}
	source := &bzpb.ModuleSource{
		Url:         "https://git.kernel.org/pub/scm/devel/pahole/pahole.git/snapshot/pahole-1.31.tar.gz",
		StripPrefix: "pahole-1.31",
	}
	r := makeBzlRepository(lbl, module, source)

	if got, want := r.Kind(), starlarkRepositoryArchiveKind; got != want {
		t.Errorf("kind = %q, want %q", got, want)
	}
	if got := r.AttrStrings("urls"); len(got) != 1 || got[0] != source.Url {
		t.Errorf("urls = %v, want [%q]", got, source.Url)
	}
	if got, want := r.AttrString("type"), "tar.gz"; got != want {
		t.Errorf("type = %q, want %q", got, want)
	}
	if got, want := r.AttrString("strip_prefix"), "pahole-1.31"; got != want {
		t.Errorf("strip_prefix = %q, want %q", got, want)
	}
	if got, want := r.AttrString("build_file_generation"), "preserve"; got != want {
		t.Errorf("build_file_generation = %q, want %q", got, want)
	}
	// Archive kind must NOT carry the local-kind path attr.
	if got := r.AttrString("path"); got != "" {
		t.Errorf("path should be empty on archive kind, got %q", got)
	}
}

