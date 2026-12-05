package main

import (
	"embed"
	"io/fs"
	"net/http"
)

// The desktop page, built by `pnpm --filter host-desktop build` into page/dist: only page/dist/.gitkeep until it is
// built, so the host builds before the page is.
//
//go:embed all:page/dist
var pageDist embed.FS

// page is the built desktop page, served at /desktop/.
func page() fs.FS {
	f, _ := fs.Sub(pageDist, "page/dist")
	return f
}

// pageHandler serves the built page at /desktop/; before it is built, /desktop/ is not found, rather than a listing
// of page/dist.
func pageHandler(dist fs.FS) http.Handler {
	if _, err := fs.Stat(dist, "index.html"); err != nil {
		return http.NotFoundHandler()
	}
	return http.StripPrefix("/desktop/", http.FileServerFS(dist))
}
