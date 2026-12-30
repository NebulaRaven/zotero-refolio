# Refolio user guide

[Back to Refolio](../README.md) · [Installation](../README.md#installation) · [简体中文](guide.zh-CN.md)

[Journal metrics](#journal-metrics) · [Citation analysis](#citation-analysis) · [Literature graphs](#literature-graphs) · [Library organization](#library-organization) · [Reading and annotation](#reading-and-annotation) · [Data and privacy](#data-and-privacy)

Open **Tools → Refolio · Settings** to enable or disable features. Restart Zotero after changing feature switches. The screenshots show published papers from several fields in Zotero 11.

## Journal metrics

In **View → Columns**, enable **Publication Tags** and **IF**. For online lookups, select EasyScholar or Garden in Refolio settings and enter the provider’s API key. Manual entries need no key.

Right-click a paper and choose **Refolio → Edit journal labels…**. Choose how to display each field.

| Option | What appears in the item list |
| --- | --- |
| Automatic | The value from the provider. If results disagree, **Rating conflicts** shows the sources and the value Refolio uses. |
| Manual | The value you enter. Other fields keep their own settings. |
| Hide | The field is omitted. |

Click **Save journal settings**. If a manual value does not appear, check that **Manual journal overrides** is enabled.

### Choose labels by discipline

Under **Journal labels**, choose the fields you want to see together. For example, set **EasyScholar fields** to `sciif, sci, pku, cssci, cscd, utd24, ft50, ccf`. Each row shows only the fields with data for that journal.

| Discipline | Paper | Journal | Example labels |
| --- | --- | --- | --- |
| Geography | [Hu, 中国人口之分布——附统计表与密度图](https://www.geog.com.cn/CN/abstract/article/0375-5444/19674) | 地理学报 | PKU Core, CSSCI, CSCD Core |
| Agriculture | [Yuan, 水稻的雄性不孕性](https://doi.org/10.1360/csb1966-11-4-185) | 科学通报 | PKU Core, CSCD Core |
| Economics | [Zhou, 中国地方官员的晋升锦标赛模式研究](https://lmeqf.pku.edu.cn/info/1098/1177.htm) | 经济研究 | PKU Core, CSSCI |
| Finance | [Markowitz, *Portfolio Selection*](https://doi.org/10.1111/j.1540-6261.1952.tb01525.x) | The Journal of Finance | [UTD24](https://jsom.utdallas.edu/the-utd-top-100-business-school-research-rankings/?page=list-of-journals), [FT50](https://library.stevens.edu/ft50) |
| Computer science | [Blei et al., *Latent Dirichlet Allocation*](https://www.jmlr.org/papers/v3/blei03a.html) | Journal of Machine Learning Research | [CCF A](https://www.ccf.org.cn/Academic_Evaluation/AI/) |
| Network science | [Watts and Strogatz, *Collective dynamics of ‘small-world’ networks*](https://doi.org/10.1038/30918) | Nature | IF 56.1, SCI Q1 |

To add the CCF rating for *Journal of Machine Learning Research* manually, open **Edit journal labels…**, enter `ccf` under **Custom field key**, and click **Add field**. Choose **Manual**, enter `A`, and save.

<details>
<summary>View the library and sources for the labels</summary>

![Eleven published papers in Zotero with journal labels for PKU Core, CSSCI, CSCD, CCF, UTD24, FT50, impact factors, and quartiles](images/library-en.png)

The labels were entered manually using the editions and metric years listed here. For example, the labels beside the 1952 paper *Portfolio Selection* show the journal’s current inclusion in business school journal lists.

Chinese journal labels use the [2023 PKU Core and 2025–2026 CSSCI and CSCD directories](../data/README.md#sources). Impact factors and quartiles are for 2025. See the figures for [Nature and Science](https://fiber.shinshu-u.ac.jp/hochi/impactfactor.html) and [Physical Review Letters](https://www.iit.comillas.edu/publicacion/info_revista/en/33/physical-review-letters).

</details>

### Match Chinese and English titles

The [journal directory](../data/README.md) contains 2,683 records from PKU Core, CSSCI, and CSCD. Of these, 2,512 have both Chinese and English titles. The directory matches names. Ratings come from a provider or your own entries.

If a provider uses a different title or abbreviation, enter it under **Query journal name** and save. The publication name in Zotero stays unchanged. Clear the field to use that name again.

### Read the rating history

Open **Journal rating history** and use **Metric year** to compare years. The example below uses [*Nature*’s impact factors and quartiles for 2023–2025](https://researchcloud.net/journal/0028-0836). **Checked (UTC)** records the date of an online lookup, so these manually entered rows show a dash.

![Nature had impact factors of 50.5, 48.5, and 56.1 in 2023, 2024, and 2025, respectively, with JCR Q1 in all three years](images/journal-history-en.png)

If a provider omits the year, you can fill it in. To add an older record, enter the year and metrics below the table and click **Add past ratings**. History edits leave the current labels unchanged.

## Citation analysis

Click the **r** above the item list, just to the right of the note button, and select **Citations**. Arrows point from a paper to the work it cites. If the graph is empty, retrieve references from Crossref or [add citations manually](#add-and-manage-citations).

### Retrieve references from Crossref

1. Under **Update scope**, choose **Selected items**, **Current view**, or **Entire library**.
2. Click **Update citations** and check how many DOIs will be sent to Crossref. After you confirm, Refolio matches references across the library and links matching editable papers as related items in Zotero.
3. To continue a paused update, select **Resume last update** under **Update scope** and click **Update citations** again.

**Update scope** controls which papers Refolio looks up in Crossref. **Scope** controls which nodes appear. The [library screenshot](#choose-labels-by-discipline) shows **Selected items** for updates and **Current view** for the graph. With **Hide isolated** checked, only the six connected papers appear. You can also filter nodes by depth and year.

### Compare papers

- Select one paper and click **Analyze citations**. Refolio lists up to 20 other papers in the library, ranked by how many references they share with the selected paper. Click a result to compare the pair.
- Select two papers in the same library and click **Analyze citations** to see their shared references and shortest citation path. Click **Swap direction** to check the reverse path.

The example library contains 11 papers. Only the six network science papers have reference lists imported from Crossref. [Callaway et al. (2000)](https://doi.org/10.1103/PhysRevLett.85.5468) cite [Albert et al. (2000)](https://doi.org/10.1038/35019019), who cite [Barabási and Albert (1999)](https://doi.org/10.1126/science.286.5439.509). The first and last papers also cite the same two studies on the [diameter](https://doi.org/10.1038/43601) and [growth](https://doi.org/10.1038/43604) of the World Wide Web.

![A two-step citation path from Callaway to Barabási and two shared references](images/citation-analysis-en.png)

Analysis uses saved citations across the library. If no path appears, check the count of missing reference lists at the top of the results.

### Add and manage citations

You can add citations even when a paper has no DOI. If prompted to query Crossref when you open the graph, choose **Skip**.

Select two editable papers in the same library and click **Add citation**. Check the **Citing paper** and **Cited paper** fields, then click **Save**.

Under **Manage citations**, search by title, author, or DOI. You can reverse or delete a manual citation, or ignore and restore a Crossref match. Zotero’s related items carry no direction. Those links remain even if you remove or ignore a citation.

## Literature graphs

Click the **r** above the item list and switch views at the top of the graph. A graph opens in the last used view, or in the **Default view** you choose in Refolio settings. In Zotero 11, each library tab has its own graph, tag panel, and column controls.

- In **Shared authors** or **Shared tags**, click an author or tag to select the corresponding papers.
- In **Note links**, select a paper to explore links and tags in its child notes. Year filters use the parent paper’s publication year.

### Academic genealogy

In **Genealogy**, choose an author from the selected papers or enter a name, then click **Search Wikidata**. Check the description to identify the researcher and click **Use this person**. Expand **Relationships and sources** to review any sources listed for a relationship.

To build a tree offline, open **Manual relationships** and select or create an advisor and a student. Choose **Doctoral supervision** or **Teacher–student** and click **Add relationship**. Open **Local genealogy** to see the result.

## Library organization

- Use tags such as `#Network science/Small worlds` and `#Network science/Web` to group papers under Network science in **Nested tags**.
- To tag the selected items, press `Ctrl + Alt + G`. You can change the shortcut in Refolio settings.
- Under **View → Columns**, enable **Rating** and **Status**. Click a star to rate a paper. To create a status, click the status cell, choose **New**, enter “Reading” and specify a color. Refolio creates the colored tag `/Reading`.
- Choose the columns you want, then right-click a column header and select **View Group → Add View** to save the layout.

## Reading and annotation

Enable **PDF styles** and **Custom annotation colours** under **Reader** in Refolio settings. Open a PDF and change its background color from the reader toolbar.

- To merge highlights across a page break, select two editable, single-page highlights on consecutive pages. Both must have the same color and author. Right-click and choose **Merge**.
- Time tracking is off by default. Enable **Record reading time** under **Reader**, restart Zotero, and select **Read Time** under **View → Columns**. Only PDFs attached to parent items count toward reading time.

## Data and privacy

You can enter ratings, add citations, build a local genealogy, and analyze saved references offline.

| Feature | What leaves Zotero |
| --- | --- |
| Journal lookup | EasyScholar or Garden receives the query title, any aliases used, and your API key. You can turn off **Fetch missing journal metrics automatically** in settings. |
| Citation updates | Crossref receives DOIs. By default, Refolio asks before looking up newly added papers or filling an empty graph. |
| Genealogy | Wikidata receives names or entity IDs. |
| TLDR | The optional panel can query Semantic Scholar by DOI. |
| Full-text translation | Running the command uploads the **full PDF** to MinerU if no cached parse is available. Translation services receive text, and CodeCogs may receive formulas. |

Refolio stores journal history, citation directions, and update progress in your local Zotero data directory. Manual citations and Crossref matches can create related-item links in Zotero. These links follow your library’s sync settings.
