//! Resolve a public GitHub release into individually selectable direct downloads.
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use url::Url;

#[derive(Deserialize, Serialize)]
pub struct Asset {
    pub name: String,
    pub size: u64,
    pub browser_download_url: String,
    pub digest: Option<String>,
}

fn release_api(address: &str) -> Result<Url> {
    let page = Url::parse(address)?;
    ensure!(
        page.scheme() == "https" && page.host_str() == Some("github.com"),
        "Choose a github.com release"
    );
    let path = page.path().trim_matches('/').split('/').collect::<Vec<_>>();
    let (owner, repo, tag) = match path.as_slice() {
        [owner, repo, "releases", "latest"] => (owner, repo, None),
        [owner, repo, "releases", "tag", tag @ ..] if !tag.is_empty() => {
            (owner, repo, Some(tag.join("/")))
        }
        _ => anyhow::bail!("Use a tagged release page or releases/latest"),
    };
    let mut api = Url::parse("https://api.github.com")?;
    let mut segments = api.path_segments_mut().expect("hierarchical API URL");
    segments.extend(["repos", owner, repo, "releases"]);
    if let Some(tag) = tag {
        let decoded = percent_encoding::percent_decode_str(&tag).decode_utf8()?;
        segments.extend(["tags", &decoded]);
    } else {
        segments.push("latest");
    }
    drop(segments);
    Ok(api)
}

pub async fn assets(address: &str, proxy: String) -> Result<Vec<Asset>> {
    #[derive(Deserialize)]
    struct Release {
        id: u64,
    }
    let mut api = release_api(address)?;
    let mut spec = crate::fetch::Spec::new(api.to_string(), ".");
    spec.proxy = proxy;
    let client = crate::fetch::stream_client(&spec).await?;
    let release: Release = client
        .get(api.clone())
        .send()
        .await?
        .error_for_status()
        .context("GitHub release lookup failed")?
        .json()
        .await?;
    let prefix = api
        .path()
        .split("/releases/")
        .next()
        .context("Invalid release endpoint")?
        .to_owned();
    api.set_path(&format!("{prefix}/releases/{}/assets", release.id));
    let mut result = Vec::new();
    for page in 1..=100 {
        let mut list: Vec<Asset> = client
            .get(api.clone())
            .query(&[("per_page", 100), ("page", page)])
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        let last = list.len() < 100;
        result.append(&mut list);
        if last {
            return Ok(result);
        }
    }
    anyhow::bail!("This release has too many assets to list")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn release_paths_stay_on_github_api() {
        assert_eq!(
            release_api("https://github.com/o/r/releases/tag/test/v1")
                .unwrap()
                .path(),
            "/repos/o/r/releases/tags/test%2Fv1"
        );
        assert_eq!(
            release_api("https://github.com/o/r/releases/latest")
                .unwrap()
                .path(),
            "/repos/o/r/releases/latest"
        );
        assert!(release_api("https://example.org/o/r/releases/latest").is_err());
        assert!(release_api("https://github.com/o/r/releases/download/v1/a").is_err());
    }
}
